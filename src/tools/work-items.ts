// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { batchApiVersion, markdownCommentsApiVersion, encodeFormattedValue } from "../utils.js";
import { fieldPatches, hubspotField, initialFieldValue, isCompanyField, updateFieldValue, type CompanySnapshot, type FieldUpdate } from "../shared/work-item-fields.js";
import { formatAuthorizationHeader } from "../shared/ado-auth.js";
import type { AuthScheme } from "../shared/ado-auth.js";
import type { ConnectionProvider, TokenProvider } from "../shared/mcp-context.js";

const WORKITEM_TOOLS = {
  my_work_items: "wit_my_work_items",
  search_work_items: "wit_search_work_items",
  list_backlogs: "wit_list_backlogs",
  list_backlog_work_items: "wit_list_backlog_work_items",
  get_work_item: "wit_get_work_item",
  get_work_items_batch_by_ids: "wit_get_work_items_batch_by_ids",
  update_work_item: "wit_update_work_item",
  create_work_item: "wit_create_work_item",
  list_work_item_comments: "wit_list_work_item_comments",
  list_work_item_revisions: "wit_list_work_item_revisions",
  get_work_items_for_iteration: "wit_get_work_items_for_iteration",
  add_work_item_comment: "wit_add_work_item_comment",
  add_child_work_items: "wit_add_child_work_items",
  link_work_item_to_pull_request: "wit_link_work_item_to_pull_request",
  get_work_item_type: "wit_get_work_item_type",
  get_query: "wit_get_query",
  get_query_results_by_id: "wit_get_query_results_by_id",
  update_work_items_batch: "wit_update_work_items_batch",
  work_items_link: "wit_work_items_link",
  work_item_unlink: "wit_work_item_unlink",
  add_artifact_link: "wit_add_artifact_link",
};

const FIXED_PROJECT_NAME = "Teamflect";
const WORK_API_VERSION = "7.1";
const WORK_API_PREVIEW_VERSION = "7.2-preview.1";
const WIT_API_VERSION = "7.1";
const WIT_QUERY_API_VERSION = "7.1-preview.2";
const WORK_ITEM_EXPAND_ENUM = ["None", "Relations", "Fields", "Links", "All"] as const;
const QUERY_EXPAND_ENUM = ["None", "Wiql", "Clauses", "All", "Minimal"] as const;
const SEARCH_WORK_ITEMS_SORT_FIELD_ENUM = ["changedDate", "createdDate", "id"] as const;
const SEARCH_WORK_ITEMS_SORT_DIRECTION_ENUM = ["desc", "asc"] as const;
const DEFAULT_WORK_ITEM_FIELDS = ["System.Id", "System.WorkItemType", "System.Title", "System.State", "System.AssignedTo", "System.ChangedDate", "System.CreatedDate"];
// Teamflect's Planning labels differ from the underlying Azure DevOps field names.
const planningFields = new Map([
  ["Domain", "Custom.Domain"],
  ["Related Module", "Custom.RelatedModule"],
  ["Tshirt", "Custom.Tshirt"],
  ["QA Effort", "Custom.QAEffort"],
  ["Priority", "Microsoft.VSTS.Common.Priority"],
  ["Release date", "Custom.Releasedate"],
  ["Tier", "Custom.Productmarketing"],
]);
const planningLabels = [...planningFields.keys()].join(", ");
const resolveField = (name: string) => planningFields.get(name) ?? name;
const fieldName = z.string().transform(resolveField);
const requestedFields = z.array(fieldName.describe(`Field reference name or Planning label (${planningLabels}).`)).optional();

const IDENTITY_FIELDS = [
  "System.AssignedTo",
  "System.CreatedBy",
  "System.ChangedBy",
  "System.AuthorizedAs",
  "Microsoft.VSTS.Common.ActivatedBy",
  "Microsoft.VSTS.Common.ResolvedBy",
  "Microsoft.VSTS.Common.ClosedBy",
];

interface WorkItemRelation {
  rel?: string;
  url?: string;
}

function getLinkTypeFromName(name: string) {
  switch (name.toLowerCase()) {
    case "parent":
      return "System.LinkTypes.Hierarchy-Reverse";
    case "child":
      return "System.LinkTypes.Hierarchy-Forward";
    case "duplicate":
      return "System.LinkTypes.Duplicate-Forward";
    case "duplicate of":
      return "System.LinkTypes.Duplicate-Reverse";
    case "related":
      return "System.LinkTypes.Related";
    case "successor":
      return "System.LinkTypes.Dependency-Forward";
    case "predecessor":
      return "System.LinkTypes.Dependency-Reverse";
    case "tested by":
      return "Microsoft.VSTS.Common.TestedBy-Forward";
    case "tests":
      return "Microsoft.VSTS.Common.TestedBy-Reverse";
    case "affects":
      return "Microsoft.VSTS.Common.Affects-Forward";
    case "affected by":
      return "Microsoft.VSTS.Common.Affects-Reverse";
    case "artifact":
      return "ArtifactLink";
    default:
      throw new Error(`Unknown link type: ${name}`);
  }
}

function escapeWiqlString(value: string): string {
  return value.replace(/'/g, "''");
}

function buildWiqlEqualityCondition(fieldName: string, values?: string[]): string | undefined {
  const normalizedValues = values?.map((value) => value.trim()).filter((value) => value.length > 0);
  if (!normalizedValues || normalizedValues.length === 0) {
    return undefined;
  }

  if (normalizedValues.length === 1) {
    return `[${fieldName}] = '${escapeWiqlString(normalizedValues[0])}'`;
  }

  return `[${fieldName}] IN (${normalizedValues.map((value) => `'${escapeWiqlString(value)}'`).join(", ")})`;
}

function formatIdentityFieldsInWorkItemBatchResponse(response: { value?: { fields?: Record<string, unknown> }[] }): void {
  const workitems = response.value ?? [];
  if (!Array.isArray(workitems)) {
    return;
  }

  workitems.forEach((item) => {
    if (!item.fields) {
      return;
    }

    IDENTITY_FIELDS.forEach((fieldName) => {
      if (item.fields && item.fields[fieldName] && typeof item.fields[fieldName] === "object") {
        const identityField = item.fields[fieldName] as { displayName?: string; uniqueName?: string };
        const name = identityField.displayName || "";
        const email = identityField.uniqueName || "";
        item.fields[fieldName] = `${name} <${email}>`.trim();
      }
    });
  });
}

function configureWorkItemTools(server: McpServer, tokenProvider: TokenProvider, connectionProvider: ConnectionProvider, userAgentProvider: () => string, authScheme: AuthScheme) {
  const getOrgUrl = async (extra?: Parameters<TokenProvider>[0]): Promise<string> => {
    const connection = await connectionProvider(extra);
    return connection.serverUrl.endsWith("/") ? connection.serverUrl.slice(0, -1) : connection.serverUrl;
  };

  const toQueryString = (query: Record<string, string | number | boolean | undefined>): string => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        params.set(key, String(value));
      }
    }
    return params.toString();
  };

  const requestAdo = async (
    extra: Parameters<TokenProvider>[0],
    path: string,
    options: {
      method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      apiVersion?: string;
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      contentType?: string;
      accept?: string;
    } = {}
  ): Promise<Response> => {
    const orgUrl = await getOrgUrl(extra);
    const token = await tokenProvider(extra);
    const apiVersion = options.apiVersion ?? WIT_API_VERSION;
    const query = toQueryString({
      ...(options.query ?? {}),
      "api-version": apiVersion,
    });

    const headers: Record<string, string> = {
      "Authorization": formatAuthorizationHeader(token, authScheme),
      "User-Agent": userAgentProvider(),
      "Accept": options.accept ?? "application/json",
    };

    if (options.body !== undefined) {
      headers["Content-Type"] = options.contentType ?? "application/json";
    }

    const response = await fetch(`${orgUrl}${path}?${query}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`${response.status} ${response.statusText}: ${errorText}`);
    }

    return response;
  };

  const requestAdoJson = async <T>(
    extra: Parameters<TokenProvider>[0],
    path: string,
    options: {
      method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      apiVersion?: string;
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      contentType?: string;
      accept?: string;
    } = {}
  ): Promise<T> => {
    const response = await requestAdo(extra, path, options);
    return (await response.json()) as T;
  };

  const requestAdoText = async (
    extra: Parameters<TokenProvider>[0],
    path: string,
    options: {
      method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      apiVersion?: string;
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      contentType?: string;
      accept?: string;
    } = {}
  ): Promise<string> => {
    const response = await requestAdo(extra, path, options);
    return response.text();
  };

  const toExpandQuery = (value?: string): string | undefined => {
    return value?.toLowerCase();
  };

  server.tool(
    WORKITEM_TOOLS.list_backlogs,
    "Receive a list of backlogs for a given project and team.",
    {
      team: z.string().describe("The name or ID of the Azure DevOps team."),
    },
    async ({ team }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const backlogs = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(project)}/${encodeURIComponent(team)}/_apis/work/backlogs`, {
          apiVersion: WORK_API_VERSION,
        });

        return {
          content: [{ type: "text", text: JSON.stringify(backlogs, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error listing backlogs: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.list_backlog_work_items,
    "Retrieve a list of backlogs of for a given project, team, and backlog category",
    {
      team: z.string().describe("The name or ID of the Azure DevOps team."),
      backlogId: z.string().describe("The ID of the backlog category to retrieve work items from."),
    },
    async ({ team, backlogId }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const workItems = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(project)}/${encodeURIComponent(team)}/_apis/work/backlogs/${encodeURIComponent(backlogId)}/workItems`, {
          apiVersion: WORK_API_VERSION,
        });

        return {
          content: [{ type: "text", text: JSON.stringify(workItems, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error listing backlog work items: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.my_work_items,
    "Retrieve a list of work items relevent to the authenticated user.",
    {
      type: z.enum(["assignedtome", "myactivity"]).default("assignedtome").describe("The type of work items to retrieve. Defaults to 'assignedtome'."),
      top: z.number().default(50).describe("The maximum number of work items to return. Defaults to 50."),
      includeCompleted: z.boolean().default(false).describe("Whether to include completed work items. Defaults to false."),
    },
    async ({ type, top, includeCompleted }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const conditions = ["[System.TeamProject] = @project"];
        if (type === "assignedtome") {
          conditions.push("[System.AssignedTo] = @Me");
        }
        if (type === "myactivity") {
          conditions.push("[System.ChangedBy] = @Me");
        }
        if (!includeCompleted) {
          conditions.push("[System.State] <> 'Closed'");
          conditions.push("[System.State] <> 'Done'");
          conditions.push("[System.State] <> 'Completed'");
          conditions.push("[System.State] <> 'Removed'");
        }

        const wiqlQuery = `Select [System.Id] From WorkItems Where ${conditions.join(" And ")} Order By [System.ChangedDate] Desc`;
        const wiqlResult = await requestAdoJson<{ workItems?: { id?: number }[] }>(extra, `/${encodeURIComponent(project)}/_apis/wit/wiql`, {
          method: "POST",
          apiVersion: WIT_API_VERSION,
          body: { query: wiqlQuery },
        });

        const ids = (wiqlResult.workItems ?? [])
          .map((item) => item.id)
          .filter((id): id is number => id !== undefined)
          .slice(0, top);
        const workItems = ids.length
          ? await requestAdoJson<unknown>(extra, `/${encodeURIComponent(project)}/_apis/wit/workitemsbatch`, {
              method: "POST",
              apiVersion: WIT_API_VERSION,
              body: {
                ids,
                fields: ["System.Id", "System.WorkItemType", "System.Title", "System.State", "System.AssignedTo", "System.ChangedDate", "System.CreatedDate"],
              },
            })
          : { value: [], count: 0 };

        return {
          content: [{ type: "text", text: JSON.stringify(workItems, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error retrieving work items: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.search_work_items,
    "Search or get the latest work items by work item type and other filters. Use this for requests like 'get the latest 200 Response bugs' or 'search for the latest Bugs'.",
    {
      workItemType: z.array(z.string()).optional().describe("Filter by exact work item type names. Supports names with spaces, for example 'Response bugs'."),
      state: z.array(z.string()).optional().describe("Filter by exact work item states."),
      assignedTo: z.array(z.string()).optional().describe("Filter by assigned-to users. Use exact display names or emails when possible."),
      areaPath: z.array(z.string()).optional().describe("Filter by exact area paths."),
      fields: requestedFields.describe("Defaults to a compact work-item summary."),
      sortBy: z.enum(SEARCH_WORK_ITEMS_SORT_FIELD_ENUM).default("changedDate").describe("Sort field to use when the user asks for the latest work items. Defaults to 'changedDate'."),
      sortDirection: z.enum(SEARCH_WORK_ITEMS_SORT_DIRECTION_ENUM).default("desc").describe("Sort direction. Use 'desc' for latest/newest requests and 'asc' for oldest."),
      skip: z.number().default(0).describe("Number of matching work items to skip for pagination."),
      top: z.number().default(50).describe("Maximum number of matching work items to return."),
    },
    async ({ workItemType, state, assignedTo, areaPath, fields, sortBy, sortDirection, skip, top }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const conditions = ["[System.TeamProject] = @project"];
        const workItemTypeCondition = buildWiqlEqualityCondition("System.WorkItemType", workItemType);
        const stateCondition = buildWiqlEqualityCondition("System.State", state);
        const assignedToCondition = buildWiqlEqualityCondition("System.AssignedTo", assignedTo);
        const areaPathCondition = buildWiqlEqualityCondition("System.AreaPath", areaPath);

        if (workItemTypeCondition) conditions.push(workItemTypeCondition);
        if (stateCondition) conditions.push(stateCondition);
        if (assignedToCondition) conditions.push(assignedToCondition);
        if (areaPathCondition) conditions.push(areaPathCondition);

        const sortFieldMap = {
          changedDate: "System.ChangedDate",
          createdDate: "System.CreatedDate",
          id: "System.Id",
        } as const;
        const wiqlQuery = `Select [System.Id] From WorkItems Where ${conditions.join(" And ")} Order By [${sortFieldMap[sortBy]}] ${sortDirection}`;
        const wiqlResult = await requestAdoJson<{ workItems?: { id?: number }[] }>(extra, `/${encodeURIComponent(project)}/_apis/wit/wiql`, {
          method: "POST",
          apiVersion: WIT_API_VERSION,
          body: { query: wiqlQuery },
        });

        const matchedIds = (wiqlResult.workItems ?? []).map((item) => item.id).filter((id): id is number => id !== undefined);
        const pageIds = matchedIds.slice(skip, skip + top);
        if (pageIds.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ count: 0, totalMatches: matchedIds.length, skip, top, value: [] }, null, 2),
              },
            ],
          };
        }

        const workItemsResponse = await requestAdoJson<{ count?: number; value?: { fields?: Record<string, unknown> }[] }>(extra, `/${encodeURIComponent(project)}/_apis/wit/workitemsbatch`, {
          method: "POST",
          apiVersion: WIT_API_VERSION,
          body: {
            ids: pageIds,
            fields: !fields || fields.length === 0 ? DEFAULT_WORK_ITEM_FIELDS : fields,
          },
        });

        formatIdentityFieldsInWorkItemBatchResponse(workItemsResponse);

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  count: workItemsResponse.count ?? workItemsResponse.value?.length ?? 0,
                  totalMatches: matchedIds.length,
                  skip,
                  top,
                  value: workItemsResponse.value ?? [],
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error searching work items: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.get_work_items_batch_by_ids,
    "Retrieve list of work items by IDs in batch.",
    {
      ids: z.array(z.number()).describe("The IDs of the work items to retrieve."),
      fields: requestedFields.describe("Defaults to a summary of each work item."),
    },
    async ({ ids, fields }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const defaultFields = ["System.Id", "System.WorkItemType", "System.Title", "System.State", "System.Parent", "System.Tags", "Microsoft.VSTS.Common.StackRank", "System.AssignedTo"];

        // If no fields are provided, use the default set of fields
        const fieldsToUse = !fields || fields.length === 0 ? defaultFields : fields;

        const workitemsResponse = await requestAdoJson<{ count?: number; value?: { fields?: Record<string, unknown> }[] }>(extra, `/${encodeURIComponent(project)}/_apis/wit/workitemsbatch`, {
          method: "POST",
          apiVersion: WIT_API_VERSION,
          body: { ids, fields: fieldsToUse },
        });

        formatIdentityFieldsInWorkItemBatchResponse(workitemsResponse);

        return {
          content: [{ type: "text", text: JSON.stringify(workitemsResponse, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error retrieving work items batch: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.get_work_item,
    "Get a single work item by ID.",
    {
      id: z.number().describe("The ID of the work item to retrieve."),
      fields: requestedFields.describe("Omit to return all fields."),
      asOf: z.coerce.date().optional().describe("Optional date string to retrieve the work item as of a specific time. If not provided, the current state will be returned."),
      expand: z
        .enum(["all", "fields", "links", "none", "relations"])
        .describe("Optional expand parameter to include additional details in the response.")
        .optional()
        .describe("Expand options include 'all', 'fields', 'links', 'none', and 'relations'. Relations can be used to get child workitems. Defaults to 'none'."),
    },
    async ({ id, fields, asOf, expand }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const workItem = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(project)}/_apis/wit/workitems/${id}`, {
          apiVersion: WIT_API_VERSION,
          query: {
            fields: fields && fields.length > 0 ? fields.join(",") : undefined,
            asOf: asOf ? asOf.toISOString() : undefined,
            $expand: toExpandQuery(expand),
          },
        });

        return {
          content: [{ type: "text", text: JSON.stringify(workItem, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";

        return {
          content: [{ type: "text", text: `Error retrieving work item: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.list_work_item_comments,
    "Retrieve list of comments for a work item by ID.",
    {
      workItemId: z.number().describe("The ID of the work item to retrieve comments for."),
      top: z.number().default(50).describe("Optional number of comments to retrieve. Defaults to all comments."),
    },
    async ({ workItemId, top }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const comments = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(project)}/_apis/wit/workItems/${workItemId}/comments`, {
          apiVersion: markdownCommentsApiVersion,
          query: {
            $top: top,
          },
        });

        return {
          content: [{ type: "text", text: JSON.stringify(comments, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error listing work item comments: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.add_work_item_comment,
    "Add comment to a work item by ID.",
    {
      workItemId: z.number().describe("The ID of the work item to add a comment to."),
      comment: z.string().describe("The text of the comment to add to the work item."),
      format: z.enum(["markdown", "html"]).optional().default("html"),
    },
    async ({ workItemId, comment, format }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const formatParameter = format === "markdown" ? 0 : 1;
        const comments = await requestAdoText(extra, `/${encodeURIComponent(project)}/_apis/wit/workItems/${workItemId}/comments`, {
          method: "POST",
          apiVersion: markdownCommentsApiVersion,
          query: {
            format: formatParameter,
          },
          body: { text: comment },
        });

        return {
          content: [{ type: "text", text: comments }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error adding work item comment: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.list_work_item_revisions,
    "Retrieve list of revisions for a work item by ID.",
    {
      workItemId: z.number().describe("The ID of the work item to retrieve revisions for."),
      top: z.number().default(50).describe("Optional number of revisions to retrieve. If not provided, all revisions will be returned."),
      skip: z.number().optional().describe("Optional number of revisions to skip for pagination. Defaults to 0."),
      expand: z.enum(WORK_ITEM_EXPAND_ENUM).default("None").optional().describe("Optional expand parameter to include additional details. Defaults to 'None'."),
    },
    async ({ workItemId, top, skip, expand }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const revisionsResponse = await requestAdoJson<{ count?: number; value?: { fields?: Record<string, unknown> }[] }>(
          extra,
          `/${encodeURIComponent(project)}/_apis/wit/workItems/${workItemId}/revisions`,
          {
            apiVersion: WIT_API_VERSION,
            query: {
              $top: top,
              $skip: skip,
              $expand: toExpandQuery(expand),
            },
          }
        );

        // Dynamically clean up identity objects in revision fields
        // Identity objects typically have properties like displayName, url, _links, id, uniqueName, imageUrl, descriptor
        const revisions = revisionsResponse.value ?? [];
        if (Array.isArray(revisions)) {
          revisions.forEach((revision) => {
            if (revision.fields) {
              Object.keys(revision.fields).forEach((fieldName) => {
                const fieldValue = revision.fields ? revision.fields[fieldName] : undefined;
                // Check if this is an identity object by looking for common identity properties
                if (
                  fieldValue &&
                  typeof fieldValue === "object" &&
                  !Array.isArray(fieldValue) &&
                  "displayName" in fieldValue &&
                  ("url" in fieldValue || "_links" in fieldValue || "uniqueName" in fieldValue)
                ) {
                  // Remove unwanted properties from identity objects
                  const identityField = fieldValue as Record<string, unknown>;
                  delete identityField.url;
                  delete identityField._links;
                  delete identityField.id;
                  delete identityField.uniqueName;
                  delete identityField.imageUrl;
                  delete identityField.descriptor;
                }
              });
            }
          });
        }

        return {
          content: [{ type: "text", text: JSON.stringify(revisionsResponse, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error listing work item revisions: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.add_child_work_items,
    "Create one or many child work items from a parent by work item type and parent id.",
    {
      parentId: z.number().describe("The ID of the parent work item to create a child work item under."),
      workItemType: z.string().describe("The type of the child work item to create."),
      items: z.array(
        z.object({
          title: z.string().describe("The title of the child work item."),
          description: z.string().describe("The description of the child work item."),
          format: z.enum(["Markdown", "Html"]).default("Html").describe("Format for the description on the child work item, e.g., 'Markdown', 'Html'. Defaults to 'Html'."),
          areaPath: z.string().optional().describe("Optional area path for the child work item."),
          iterationPath: z.string().optional().describe("Optional iteration path for the child work item."),
        })
      ),
    },
    async ({ parentId, workItemType, items }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const orgUrl = await getOrgUrl(extra);

        if (items.length > 50) {
          return {
            content: [{ type: "text", text: `A maximum of 50 child work items can be created in a single call.` }],
            isError: true,
          };
        }

        const body = items.map((item, x) => {
          const encodedDescription = encodeFormattedValue(item.description, item.format);

          const ops = [
            {
              op: "add",
              path: "/id",
              value: `-${x + 1}`,
            },
            {
              op: "add",
              path: "/fields/System.Title",
              value: item.title,
            },
            {
              op: "add",
              path: "/fields/System.Description",
              value: encodedDescription,
            },
            {
              op: "add",
              path: "/fields/Microsoft.VSTS.TCM.ReproSteps",
              value: encodedDescription,
            },
            {
              op: "add",
              path: "/relations/-",
              value: {
                rel: "System.LinkTypes.Hierarchy-Reverse",
                url: `${orgUrl}/${project}/_apis/wit/workItems/${parentId}`,
              },
            },
          ];

          if (item.areaPath && item.areaPath.trim().length > 0) {
            ops.push({
              op: "add",
              path: "/fields/System.AreaPath",
              value: item.areaPath,
            });
          }

          if (item.iterationPath && item.iterationPath.trim().length > 0) {
            ops.push({
              op: "add",
              path: "/fields/System.IterationPath",
              value: item.iterationPath,
            });
          }

          if (item.format && item.format === "Markdown") {
            ops.push({
              op: "add",
              path: "/multilineFieldsFormat/System.Description",
              value: item.format,
            });

            ops.push({
              op: "add",
              path: "/multilineFieldsFormat/Microsoft.VSTS.TCM.ReproSteps",
              value: item.format,
            });
          }

          return {
            method: "PATCH",
            uri: `/${project}/_apis/wit/workitems/$${workItemType}?api-version=${batchApiVersion}`,
            headers: {
              "Content-Type": "application/json-patch+json",
            },
            body: ops,
          };
        });

        const result = await requestAdoJson<unknown>(extra, `/_apis/wit/$batch`, {
          method: "PATCH",
          apiVersion: batchApiVersion,
          body,
        });

        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";

        return {
          content: [{ type: "text", text: `Error creating child work items: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.link_work_item_to_pull_request,
    "Link a single work item to an existing pull request.",
    {
      projectId: z.string().describe("The project ID of the Azure DevOps project (note: project name is not valid)."),
      repositoryId: z.string().describe("The ID of the repository containing the pull request. Do not use the repository name here, use the ID instead."),
      pullRequestId: z.number().describe("The ID of the pull request to link to."),
      workItemId: z.number().describe("The ID of the work item to link to the pull request."),
      pullRequestProjectId: z.string().optional().describe("The project ID containing the pull request. If not provided, defaults to the work item's project ID (for same-project linking)."),
    },
    async ({ projectId, repositoryId, pullRequestId, workItemId, pullRequestProjectId }, extra) => {
      try {
        // Create artifact link relation using vstfs format
        // Format: vstfs:///Git/PullRequestId/{project}/{repositoryId}/{pullRequestId}
        const artifactProjectId = pullRequestProjectId && pullRequestProjectId.trim() !== "" ? pullRequestProjectId : projectId;
        const artifactPathValue = `${artifactProjectId}/${repositoryId}/${pullRequestId}`;
        const vstfsUrl = `vstfs:///Git/PullRequestId/${encodeURIComponent(artifactPathValue)}`;

        // Use the PATCH document format for adding a relation
        const patchDocument = [
          {
            op: "add",
            path: "/relations/-",
            value: {
              rel: "ArtifactLink",
              url: vstfsUrl,
              attributes: {
                name: "Pull Request",
              },
            },
          },
        ];

        // Use REST update to add artifact link relation.
        const workItem = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(projectId)}/_apis/wit/workitems/${workItemId}`, {
          method: "PATCH",
          apiVersion: WIT_API_VERSION,
          contentType: "application/json-patch+json",
          body: patchDocument,
        });

        if (!workItem) {
          return { content: [{ type: "text", text: "Work item update failed" }], isError: true };
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  workItemId,
                  pullRequestId,
                  success: true,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";

        return {
          content: [{ type: "text", text: `Error linking work item to pull request: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.get_work_items_for_iteration,
    "Retrieve a list of work items for a specified iteration.",
    {
      team: z.string().optional().describe("The name or ID of the Azure DevOps team. If not provided, the default team will be used."),
      iterationId: z.string().describe("The ID of the iteration to retrieve work items for."),
    },
    async ({ team, iterationId }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const teamSegment = team ? `/${encodeURIComponent(team)}` : "";
        const workItems = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(project)}${teamSegment}/_apis/work/teamsettings/iterations/${encodeURIComponent(iterationId)}/workitems`, {
          apiVersion: WORK_API_PREVIEW_VERSION,
        });

        return {
          content: [{ type: "text", text: JSON.stringify(workItems, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error retrieving work items for iteration: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  const companySnapshots = async (extra: Parameters<TokenProvider>[0], updates: (FieldUpdate & { id: number })[]) => {
    const ids = [...new Set(updates.filter(({ path }) => isCompanyField(path)).map(({ id }) => id))];
    const snapshots = new Map<number, CompanySnapshot>();
    if (!ids.length) return snapshots;
    const { value } = await requestAdoJson<{ value: CompanySnapshot[] }>(extra, `/${FIXED_PROJECT_NAME}/_apis/wit/workitemsbatch`, {
      method: "POST",
      body: { ids, fields: ["System.Id", hubspotField] },
    });
    for (const item of value) {
      if (Number.isInteger(item.rev) && item.fields) snapshots.set(item.id, item);
    }
    for (const id of ids) {
      if (!snapshots.has(id)) throw new Error(`Cannot read the current HubSpot selection and revision for work item ${id}.`);
    }
    return snapshots;
  };

  const updateFields = {
    op: z
      .string()
      .transform((op) => op.toLowerCase())
      .pipe(z.enum(["add", "replace", "remove"]))
      .default("add")
      .describe("Use add to set or change a field, replace for existing fields, or remove without value to clear the entire field."),
    path: z
      .string()
      .transform((path) => path.replace(/^\/fields\/(.+)$/, (_, name: string) => "/fields/" + resolveField(name)))
      .describe(`Use /fields/ followed by a reference name (e.g. Custom.Domain or Custom.HubspotCompanies) or a Planning label (${planningLabels}).`),
    value: updateFieldValue
      .optional()
      .describe("Required unless removing. For Custom.HubspotCompanies use {add: [{id, name}], removeIds: [id]} or {set: [{id, name}]} for full replacement. Verify IDs in HubSpot first."),
  };

  server.tool(
    WORKITEM_TOOLS.update_work_item,
    "Update standard or custom fields by ID. Use wit_get_work_item_type with planningFieldsOnly or customFieldsOnly for picklists. For HubSpot companies, add or unlink by verified company ID.",
    {
      id: z.number().describe("The ID of the work item to update."),
      updates: z.array(z.object(updateFields).strict()).min(1).describe("Field changes to apply together. Combine all company changes in one entry."),
    },
    async ({ id, updates }, extra) => {
      try {
        const snapshots = await companySnapshots(
          extra,
          updates.map((update) => ({ ...update, id }))
        );
        const apiUpdates = fieldPatches(updates, snapshots.get(id));
        if (!apiUpdates.length) return { content: [{ type: "text", text: JSON.stringify({ id, unchanged: true }) }] };

        const updatedWorkItem = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(FIXED_PROJECT_NAME)}/_apis/wit/workitems/${id}`, {
          method: "PATCH",
          apiVersion: WIT_API_VERSION,
          contentType: "application/json-patch+json",
          body: apiUpdates,
        });

        return {
          content: [{ type: "text", text: JSON.stringify(updatedWorkItem, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error updating work item: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.get_work_item_type,
    "Get fields and states for a work item type. Use planningFieldsOnly or customFieldsOnly for field reference names, requirements and allowed picklist values.",
    {
      workItemType: z.string().describe("The exact work item type name whose definition you want to inspect."),
      planningFieldsOnly: z.boolean().optional().describe(`Return available Planning fields by form label (${planningLabels}).`),
      customFieldsOnly: z.boolean().optional().describe("Return just the custom fields and their allowed values for this type."),
    },
    async ({ workItemType, customFieldsOnly, planningFieldsOnly }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        if (customFieldsOnly && planningFieldsOnly) throw new Error("Choose either customFieldsOnly or planningFieldsOnly.");
        if (customFieldsOnly || planningFieldsOnly) {
          const { value } = await requestAdoJson<{ value: { referenceName: string }[] }>(extra, `/${project}/_apis/wit/workitemtypes/${encodeURIComponent(workItemType)}/fields`, {
            query: { $expand: "all" },
          });
          const fields = planningFieldsOnly
            ? [...planningFields].flatMap(([label, reference]) => {
                const field = value.find((candidate) => candidate.referenceName === reference);
                return field ? [{ ...field, label }] : [];
              })
            : value.filter((field) => field.referenceName.startsWith("Custom."));
          return { content: [{ type: "text", text: JSON.stringify({ workItemType, fields }, null, 2) }] };
        }
        const workItemTypeInfo = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(project)}/_apis/wit/workitemtypes/${encodeURIComponent(workItemType)}`, { apiVersion: WIT_API_VERSION });

        return {
          content: [{ type: "text", text: JSON.stringify(workItemTypeInfo, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error retrieving work item type: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.create_work_item,
    "Create a work item with standard and custom fields. Discover picklists via wit_get_work_item_type with planningFieldsOnly or customFieldsOnly.",
    {
      workItemType: z.string().describe("The type of work item to create, e.g., 'Task', 'Bug', etc."),
      fields: z
        .array(
          z.object({
            name: fieldName.describe(`Field reference name (e.g. System.Title) or Planning label (${planningLabels}).`),
            value: initialFieldValue.describe("Field value. For Custom.HubspotCompanies use {set: [{id, name}]} with verified HubSpot company IDs."),
            format: z.enum(["Html", "Markdown"]).optional().describe("the format of the field value, e.g., 'Html', 'Markdown'. Optional, defaults to 'Html'."),
          })
        )
        .describe("Fields to set on the new work item."),
    },
    async ({ workItemType, fields }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const document = fieldPatches(fields.map(({ name, value, format }) => ({ op: "add", path: `/fields/${name}`, value, format })));

        const newWorkItem = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(project)}/_apis/wit/workitems/$${encodeURIComponent(workItemType)}`, {
          method: "POST",
          apiVersion: WIT_API_VERSION,
          contentType: "application/json-patch+json",
          body: document,
        });

        if (!newWorkItem) {
          return { content: [{ type: "text", text: "Work item was not created" }], isError: true };
        }

        return {
          content: [{ type: "text", text: JSON.stringify(newWorkItem, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";

        return {
          content: [{ type: "text", text: `Error creating work item: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.get_query,
    "Get metadata for a saved work item query by its ID or path. Do not use this for ad hoc latest/search requests.",
    {
      query: z.string().describe("The ID or path of the query to retrieve."),
      expand: z.enum(QUERY_EXPAND_ENUM).optional().describe("Optional expand parameter to include additional details in the response. Defaults to 'None'."),
      depth: z.number().default(0).describe("Optional depth parameter to specify how deep to expand the query. Defaults to 0."),
      includeDeleted: z.boolean().default(false).describe("Whether to include deleted items in the query results. Defaults to false."),
      useIsoDateFormat: z.boolean().default(false).describe("Whether to use ISO date format in the response. Defaults to false."),
    },
    async ({ query, expand, depth, includeDeleted, useIsoDateFormat }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const encodedQuery = query
          .split("/")
          .filter((segment) => segment.length > 0)
          .map((segment) => encodeURIComponent(segment))
          .join("/");

        const queryDetails = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(project)}/_apis/wit/queries/${encodedQuery}`, {
          apiVersion: WIT_QUERY_API_VERSION,
          query: {
            $expand: toExpandQuery(expand),
            depth,
            includeDeleted,
            useIsoDateFormat,
          },
        });

        return {
          content: [{ type: "text", text: JSON.stringify(queryDetails, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error retrieving query: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.get_query_results_by_id,
    "Execute a saved work item query by its query ID. Use this only when you already have a query ID, not for ad hoc requests like 'get the latest bugs'. Supports full or IDs-only response types.",
    {
      id: z.string().describe("The ID of the saved query to execute."),
      team: z.string().optional().describe("The name or ID of the Azure DevOps team. If not provided, the default team will be used."),
      timePrecision: z.boolean().optional().describe("Whether to include time precision in the results. Defaults to false."),
      top: z.number().default(50).describe("The maximum number of results to return. Defaults to 50."),
      responseType: z.enum(["full", "ids"]).default("full").describe("Response type: 'full' returns complete query results (default), 'ids' returns only work item IDs for reduced payload size."),
    },
    async ({ id, team, timePrecision, top, responseType }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const teamSegment = team ? `/${encodeURIComponent(team)}` : "";
        const queryResult = await requestAdoJson<{ workItems?: { id?: number }[] }>(extra, `/${encodeURIComponent(project)}${teamSegment}/_apis/wit/wiql/${encodeURIComponent(id)}`, {
          apiVersion: WIT_QUERY_API_VERSION,
          query: {
            timePrecision,
            $top: top,
          },
        });

        // If ids mode, extract and return only the IDs
        if (responseType === "ids") {
          const ids = queryResult.workItems?.map((workItem) => workItem.id).filter((id): id is number => id !== undefined) || [];
          return {
            content: [{ type: "text", text: JSON.stringify({ ids, count: ids.length }, null, 2) }],
          };
        }

        // Default: return full query results
        return {
          content: [{ type: "text", text: JSON.stringify(queryResult, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error retrieving query results: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.update_work_items_batch,
    "Update standard and custom fields in batch, including HubSpot companies. Use the same field paths and values as wit_update_work_item.",
    {
      updates: z
        .array(
          z
            .object({
              ...updateFields,
              id: z.number().describe("The ID of the work item to update."),
              format: z.enum(["Html", "Markdown"]).optional().describe("The format of the field value. Only to be used for large text fields. e.g., 'Html', 'Markdown'. Optional, defaults to 'Html'."),
            })
            .strict()
        )
        .min(1)
        .describe("An array of updates to apply to work items. Each update should include the operation (op), work item ID (id), field path (path), and new value (value)."),
    },
    async ({ updates }, extra) => {
      try {
        const snapshots = await companySnapshots(extra, updates);
        const uniqueIds = [...new Set(updates.map(({ id }) => id))];
        const unchanged: number[] = [];
        const body = [];
        for (const id of uniqueIds) {
          const operations = fieldPatches(
            updates.filter((update) => update.id === id),
            snapshots.get(id)
          );
          if (!operations.length) {
            unchanged.push(id);
            continue;
          }
          body.push({
            method: "PATCH",
            uri: `/_apis/wit/workitems/${id}?api-version=${batchApiVersion}`,
            headers: {
              "Content-Type": "application/json-patch+json",
            },
            body: operations,
          });
        }
        if (!body.length) return { content: [{ type: "text", text: JSON.stringify({ unchanged }) }] };

        const result = await requestAdoJson<unknown>(extra, `/_apis/wit/$batch`, {
          method: "PATCH",
          apiVersion: batchApiVersion,
          body,
        });

        return {
          content: [{ type: "text", text: JSON.stringify(unchanged.length ? { unchanged, submitted: uniqueIds.filter((id) => !unchanged.includes(id)), result } : result, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error updating work items in batch: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.work_items_link,
    "Link work items together in batch.",
    {
      updates: z
        .array(
          z.object({
            id: z.number().describe("The ID of the work item to update."),
            linkToId: z.number().describe("The ID of the work item to link to."),
            type: z
              .enum(["parent", "child", "duplicate", "duplicate of", "related", "successor", "predecessor", "tested by", "tests", "affects", "affected by"])
              .default("related")
              .describe(
                "Type of link to create between the work items. Options include 'parent', 'child', 'duplicate', 'duplicate of', 'related', 'successor', 'predecessor', 'tested by', 'tests', 'affects', and 'affected by'. Defaults to 'related'."
              ),
            comment: z.string().optional().describe("Optional comment to include with the link. This can be used to provide additional context for the link being created."),
          })
        )
        .describe(""),
    },
    async ({ updates }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const orgUrl = await getOrgUrl(extra);

        // Extract unique IDs from the updates array
        const uniqueIds = Array.from(new Set(updates.map((update) => update.id)));

        const body = uniqueIds.map((id) => ({
          method: "PATCH",
          uri: `/_apis/wit/workitems/${id}?api-version=${batchApiVersion}`,
          headers: {
            "Content-Type": "application/json-patch+json",
          },
          body: updates
            .filter((update) => update.id === id)
            .map(({ linkToId, type, comment }) => ({
              op: "add",
              path: "/relations/-",
              value: {
                rel: `${getLinkTypeFromName(type)}`,
                url: `${orgUrl}/${project}/_apis/wit/workItems/${linkToId}`,
                attributes: {
                  comment: comment || "",
                },
              },
            })),
        }));

        const result = await requestAdoJson<unknown>(extra, `/_apis/wit/$batch`, {
          method: "PATCH",
          apiVersion: batchApiVersion,
          body,
        });

        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
        return {
          content: [{ type: "text", text: `Error linking work items: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.work_item_unlink,
    "Remove one or many links from a single work item",
    {
      id: z.number().describe("The ID of the work item to remove the links from."),
      type: z
        .enum(["parent", "child", "duplicate", "duplicate of", "related", "successor", "predecessor", "tested by", "tests", "affects", "affected by", "artifact"])
        .default("related")
        .describe(
          "Type of link to remove. Options include 'parent', 'child', 'duplicate', 'duplicate of', 'related', 'successor', 'predecessor', 'tested by', 'tests', 'affects', 'affected by', and 'artifact'. Defaults to 'related'."
        ),
      url: z.string().optional().describe("Optional URL to match for the link to remove. If not provided, all links of the specified type will be removed."),
    },
    async ({ id, type, url }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        const workItem = await requestAdoJson<{ relations?: WorkItemRelation[] }>(extra, `/${encodeURIComponent(project)}/_apis/wit/workitems/${id}`, {
          apiVersion: WIT_API_VERSION,
          query: {
            $expand: "relations",
          },
        });
        const relations: WorkItemRelation[] = workItem.relations ?? [];
        const linkType = getLinkTypeFromName(type);

        let relationIndexes: number[] = [];

        if (url && url.trim().length > 0) {
          // If url is provided, find relations matching both rel type and url
          relationIndexes = relations.map((relation, idx) => (relation.url === url ? idx : -1)).filter((idx) => idx !== -1);
        } else {
          // If url is not provided, find all relations matching rel type
          relationIndexes = relations.map((relation, idx) => (relation.rel === linkType ? idx : -1)).filter((idx) => idx !== -1);
        }

        if (relationIndexes.length === 0) {
          return {
            content: [{ type: "text", text: `No matching relations found for link type '${type}'${url ? ` and URL '${url}'` : ""}.\n${JSON.stringify(relations, null, 2)}` }],
            isError: true,
          };
        }

        // Get the relations that will be removed for logging
        const removedRelations = relationIndexes.map((idx) => relations[idx]);

        // Sort indexes in descending order to avoid index shifting when removing
        relationIndexes.sort((a, b) => b - a);

        const apiUpdates = relationIndexes.map((idx) => ({
          op: "remove",
          path: `/relations/${idx}`,
        }));

        const updatedWorkItem = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(project)}/_apis/wit/workitems/${id}`, {
          method: "PATCH",
          apiVersion: WIT_API_VERSION,
          contentType: "application/json-patch+json",
          body: apiUpdates,
        });

        return {
          content: [
            {
              type: "text",
              text:
                `Removed ${removedRelations.length} link(s) of type '${type}':\n` +
                JSON.stringify(removedRelations, null, 2) +
                `\n\nUpdated work item result:\n` +
                JSON.stringify(updatedWorkItem, null, 2),
            },
          ],
          isError: false,
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error unlinking work item: ${error instanceof Error ? error.message : "Unknown error occurred"}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    WORKITEM_TOOLS.add_artifact_link,
    "Add artifact links (repository, branch, commit, builds) to work items. You can either provide the full vstfs URI or the individual components to build it automatically.",
    {
      workItemId: z.number().describe("The ID of the work item to add the artifact link to."),

      // Option 1: Provide full URI directly
      artifactUri: z.string().optional().describe("The complete VSTFS URI of the artifact to link. If provided, individual component parameters are ignored."),

      // Option 2: Provide individual components to build URI automatically based on linkType
      projectId: z.string().optional().describe("The project ID (GUID) containing the artifact. Required for Git artifacts when artifactUri is not provided."),
      repositoryId: z.string().optional().describe("The repository ID (GUID) containing the artifact. Required for Git artifacts when artifactUri is not provided."),
      branchName: z.string().optional().describe("The branch name (e.g., 'main'). Required when linkType is 'Branch'."),
      commitId: z.string().optional().describe("The commit SHA hash. Required when linkType is 'Fixed in Commit'."),
      pullRequestId: z.number().optional().describe("The pull request ID. Required when linkType is 'Pull Request'."),
      buildId: z.number().optional().describe("The build ID. Required when linkType is 'Build', 'Found in build', or 'Integrated in build'."),

      linkType: z
        .enum([
          "Branch",
          "Build",
          "Fixed in Changeset",
          "Fixed in Commit",
          "Found in build",
          "Integrated in build",
          "Model Link",
          "Pull Request",
          "Related Workitem",
          "Result Attachment",
          "Source Code File",
          "Tag",
          "Test Result",
          "Wiki",
        ])
        .default("Branch")
        .describe("Type of artifact link, defaults to 'Branch'. This determines both the link type and how to build the VSTFS URI from individual components."),
      comment: z.string().optional().describe("Comment to include with the artifact link."),
    },
    async ({ workItemId, artifactUri, projectId, repositoryId, branchName, commitId, pullRequestId, buildId, linkType, comment }, extra) => {
      const project = FIXED_PROJECT_NAME;
      try {
        let finalArtifactUri: string;

        if (artifactUri) {
          // Use the provided full URI
          finalArtifactUri = artifactUri;
        } else {
          // Build the URI from individual components based on linkType
          switch (linkType) {
            case "Branch":
              if (!projectId || !repositoryId || !branchName) {
                return {
                  content: [{ type: "text", text: "For 'Branch' links, 'projectId', 'repositoryId', and 'branchName' are required." }],
                  isError: true,
                };
              }
              finalArtifactUri = `vstfs:///Git/Ref/${encodeURIComponent(projectId)}%2F${encodeURIComponent(repositoryId)}%2FGB${encodeURIComponent(branchName)}`;
              break;

            case "Fixed in Commit":
              if (!projectId || !repositoryId || !commitId) {
                return {
                  content: [{ type: "text", text: "For 'Fixed in Commit' links, 'projectId', 'repositoryId', and 'commitId' are required." }],
                  isError: true,
                };
              }
              finalArtifactUri = `vstfs:///Git/Commit/${encodeURIComponent(projectId)}%2F${encodeURIComponent(repositoryId)}%2F${encodeURIComponent(commitId)}`;
              break;

            case "Pull Request":
              if (!projectId || !repositoryId || pullRequestId === undefined) {
                return {
                  content: [{ type: "text", text: "For 'Pull Request' links, 'projectId', 'repositoryId', and 'pullRequestId' are required." }],
                  isError: true,
                };
              }
              finalArtifactUri = `vstfs:///Git/PullRequestId/${encodeURIComponent(projectId)}%2F${encodeURIComponent(repositoryId)}%2F${encodeURIComponent(pullRequestId.toString())}`;
              break;

            case "Build":
            case "Found in build":
            case "Integrated in build":
              if (buildId === undefined) {
                return {
                  content: [{ type: "text", text: `For '${linkType}' links, 'buildId' is required.` }],
                  isError: true,
                };
              }
              finalArtifactUri = `vstfs:///Build/Build/${encodeURIComponent(buildId.toString())}`;
              break;

            default:
              return {
                content: [{ type: "text", text: `URI building from components is not supported for link type '${linkType}'. Please provide the full 'artifactUri' instead.` }],
                isError: true,
              };
          }
        }

        // Create the patch document for adding an artifact link relation
        const patchDocument = [
          {
            op: "add",
            path: "/relations/-",
            value: {
              rel: "ArtifactLink",
              url: finalArtifactUri,
              attributes: {
                name: linkType,
                ...(comment && { comment }),
              },
            },
          },
        ];

        // Use REST update to add artifact link relation.
        const workItem = await requestAdoJson<unknown>(extra, `/${encodeURIComponent(project)}/_apis/wit/workitems/${workItemId}`, {
          method: "PATCH",
          apiVersion: WIT_API_VERSION,
          contentType: "application/json-patch+json",
          body: patchDocument,
        });

        if (!workItem) {
          return { content: [{ type: "text", text: "Work item update failed" }], isError: true };
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  workItemId,
                  artifactUri: finalArtifactUri,
                  linkType,
                  comment: comment || null,
                  success: true,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";

        return {
          content: [{ type: "text", text: `Error adding artifact link to work item: ${errorMessage}` }],
          isError: true,
        };
      }
    }
  );
}

export { WORKITEM_TOOLS, configureWorkItemTools };
