// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const graphOrigin = "https://graph.microsoft.com";
const todoRoot = "/v1.0/me/todo/lists";

export class GraphError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly requestId?: string,
    readonly retryAfter?: string
  ) {
    super(`Microsoft Graph request failed (${status}, ${code}).${status === 401 || status === 403 ? " Check Microsoft sign-in, Tasks.ReadWrite consent, and access to To Do." : ""}`);
  }
}

export function segment(id: string): string {
  if (!id.trim() || id === "." || id === "..") throw new Error("A valid item ID is required.");
  return encodeURIComponent(id);
}

export function listPath(listId: string): string {
  return `${todoRoot}/${segment(listId)}`;
}

export function taskPath(listId: string, taskId: string): string {
  return `${listPath(listId)}/tasks/${segment(taskId)}`;
}

// Graph can return /users/{id} and OData keys such as lists('encoded-id').
// Decode each segment once, retaining opaque IDs as separate values so encoded
// slashes cannot change the collection hierarchy. Never rewrite the nextLink.
function collectionPath(pathname: string, userId?: string): string | undefined {
  let parts: string[];
  try {
    parts = pathname.split("/").slice(1).map(decodeURIComponent);
  } catch {
    return undefined;
  }
  const key = (resource: string): string | undefined => {
    const part = parts.shift();
    if (part === resource) return parts.shift() || undefined;
    return part?.match(new RegExp(`^${resource}\\('((?:[^']|'')+)'\\)$`))?.[1].replace(/''/g, "'");
  };
  if (parts.shift() !== "v1.0") return undefined;
  if (parts[0] === "me") parts.shift();
  else {
    const principal = key("users");
    if (!userId || principal?.toLowerCase() !== userId.toLowerCase()) return undefined;
  }
  if (parts.shift() !== "todo") return undefined;
  if (parts.length === 1 && parts[0] === "lists") return JSON.stringify(["lists"]);
  const listId = key("lists");
  if (!listId) return undefined;
  if (parts.length === 1 && parts[0] === "tasks") return JSON.stringify(["lists", listId, "tasks"]);
  const taskId = key("tasks");
  if (taskId && parts.length === 1 && parts[0] === "checklistItems") return JSON.stringify(["lists", listId, "tasks", taskId, "checklistItems"]);
  return undefined;
}

export class GraphClient {
  constructor(
    private readonly getToken: () => Promise<string>,
    private readonly fetchGraph: typeof fetch = fetch,
    private readonly userId?: string
  ) {}

  private validateUrl(url: URL, expectedPath?: string): void {
    const collection = collectionPath(url.pathname, this.userId);
    if (
      url.origin !== graphOrigin ||
      url.username ||
      url.password ||
      url.hash ||
      (!url.pathname.startsWith(`${todoRoot}/`) && url.pathname !== todoRoot && !collection) ||
      (expectedPath && (!collection || collection !== collectionPath(expectedPath, this.userId)))
    ) {
      throw new Error("The continuation URL must belong to the same Microsoft Graph To Do collection.");
    }
  }

  async request(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    const url = new URL(path, graphOrigin);
    this.validateUrl(url);
    const token = await this.getToken();
    const fetchGraph = this.fetchGraph;
    const response = await fetchGraph(url.href, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      let code = "request_failed";
      try {
        const payload = (await response.json()) as {
          error?: { code?: unknown };
        };
        if (typeof payload.error?.code === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(payload.error.code)) code = payload.error.code;
      } catch {
        /* Never include upstream bodies or credentials in errors. */
      }
      throw new GraphError(response.status, code, response.headers.get("request-id") ?? undefined, response.headers.get("retry-after") ?? undefined);
    }
    if (response.status === 204) return { deleted: true };
    return response.json();
  }

  async page(path: string, options: { cursor?: string; top?: number; filter?: string } = {}): Promise<{ items: unknown[]; nextCursor?: string }> {
    const url = options.cursor ? new URL(options.cursor) : new URL(path, graphOrigin);
    this.validateUrl(url, path);
    if (!options.cursor && options.top !== undefined) url.searchParams.set("$top", String(options.top));
    if (!options.cursor && options.filter !== undefined) url.searchParams.set("$filter", options.filter);
    const payload = (await this.request("GET", url.href)) as {
      "value"?: unknown;
      "@odata.nextLink"?: unknown;
    };
    if (!Array.isArray(payload.value)) throw new Error("Microsoft Graph returned an invalid collection response.");
    let nextCursor: string | undefined;
    if (typeof payload["@odata.nextLink"] === "string") {
      const next = new URL(payload["@odata.nextLink"]);
      this.validateUrl(next, path);
      nextCursor = next.href;
    }
    return { items: payload.value, ...(nextCursor ? { nextCursor } : {}) };
  }
}

export const listsPath = todoRoot;
