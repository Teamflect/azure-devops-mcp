// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getBearerHandler, getPersonalAccessTokenHandler, WebApi } from "azure-devops-node-api";

import { configureAllTools } from "./tools.js";
import { UserAgentComposer } from "./useragent.js";
import { packageVersion } from "./version.js";
import { logger } from "./logger.js";
import { createPatAuthInfo, getPatTokenFromUrl, resolveAuthScheme, resolvePatToken } from "./shared/ado-auth.js";
import type { ConnectionProvider, McpRequestExtra, TokenProvider } from "./shared/mcp-context.js";
import { StreamableHttpFetchTransport } from "./transport/streamable-http-fetch.js";
import { createClientSecretTokenProvider } from "./shared/client-secret-auth.js";
import { RemoteOAuth, type RemoteAuthorization } from "./shared/remote-oauth.js";
import { createTodoEndpoint, type TodoEnv } from "./todo/endpoint.js";
import { createCannyEndpoint, type CannyEnv } from "./canny/endpoint.js";
import { createKnowledgeEndpoint, type KnowledgeEnv } from "./knowledge/endpoint.js";
import { createMarketingEndpoint, type MarketingEnv } from "./marketing/endpoint.js";
import type { OAuthBroker, BrokerEnv } from "./shared/oauth-broker.js";

export interface Env extends TodoEnv, CannyEnv, BrokerEnv, KnowledgeEnv, MarketingEnv {
  ADO_ORG: string;
  ADO_AUTH_TYPE?: string;
  ADO_MCP_AUTH_TOKEN?: string;
  ADO_PAT?: string;
  ADO_TENANT_ID?: string;
  ADO_CLIENT_ID?: string;
  ADO_CLIENT_SECRET?: string;
  MCP_HTTP_PATH?: string;
  MCP_ENABLE_JSON_RESPONSE?: string;
  MCP_STATEFUL?: string;
  MCP_ALLOWED_ORIGINS?: string;
  MCP_ALLOWED_HOSTS?: string;
  MCP_ENABLE_DNS_REBINDING_PROTECTION?: string;
  MCP_PUBLIC_URL?: string;
  MCP_OAUTH_SCOPE?: string;
}

interface WorkerConnection {
  server: McpServer;
  transport: StreamableHttpFetchTransport;
}

interface WorkerState {
  connection?: WorkerConnection;
  createConnection: () => Promise<WorkerConnection>;
  oauth?: RemoteAuthorization;
  authenticationType: string;
  path: string;
}

const cachedStates = new WeakMap<Env, WorkerState>();
const todoEndpoints = new WeakMap<Env, ReturnType<typeof createTodoEndpoint>>();
const cannyEndpoints = new WeakMap<Env, ReturnType<typeof createCannyEndpoint>>();
const knowledgeEndpoints = new WeakMap<Env, ReturnType<typeof createKnowledgeEndpoint>>();
const marketingEndpoints = new WeakMap<Env, ReturnType<typeof createMarketingEndpoint>>();
const oauthBrokers = new WeakMap<Env, Promise<OAuthBroker>>();

function parseCsv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function getEnvValue(env: Env, key: keyof Omit<Env, "OAUTH_KV" | "KNOWLEDGE_RECEIPTS" | "MARKETING_INSIGHTS">): string | undefined {
  return env[key];
}

async function initWorker(env: Env, broker?: OAuthBroker): Promise<WorkerState> {
  const cachedState = cachedStates.get(env);
  if (cachedState) {
    return cachedState;
  }

  const orgName = getEnvValue(env, "ADO_ORG");
  if (!orgName) {
    throw new Error("Missing required env var ADO_ORG.");
  }

  const authenticationType = getEnvValue(env, "ADO_AUTH_TYPE") ?? (getEnvValue(env, "ADO_MCP_AUTH_TOKEN") || getEnvValue(env, "ADO_PAT") ? "envvar" : "pat");
  const authScheme = resolveAuthScheme(authenticationType);
  const tenantId = getEnvValue(env, "ADO_TENANT_ID");
  const clientId = getEnvValue(env, "ADO_CLIENT_ID");
  const clientSecret = getEnvValue(env, "ADO_CLIENT_SECRET");
  const path = getEnvValue(env, "MCP_HTTP_PATH") ?? "/mcp";
  const oauth =
    broker?.getResource(env.MCP_PUBLIC_URL) ??
    (authenticationType === "oauth"
      ? new RemoteOAuth({
          tenantId,
          clientId,
          clientSecret,
          resourceUrl: env.MCP_PUBLIC_URL,
          scope: env.MCP_OAUTH_SCOPE,
        })
      : undefined);
  if (oauth && oauth.resource.pathname !== path) {
    throw new Error("MCP_PUBLIC_URL must include the same path as MCP_HTTP_PATH.");
  }
  const clientSecretTokenProvider = authenticationType === "clientsecret" && tenantId && clientId && clientSecret ? createClientSecretTokenProvider(tenantId, clientId, clientSecret) : undefined;

  const tokenProvider: TokenProvider = async (extra?: McpRequestExtra) => {
    if (oauth) return oauth.getDownstreamToken(extra?.authInfo);
    if (authenticationType === "envvar") {
      const token = resolvePatToken(extra?.authInfo?.token, getEnvValue(env, "ADO_MCP_AUTH_TOKEN"), getEnvValue(env, "ADO_PAT"));
      if (!token) {
        throw new Error("Missing ADO_MCP_AUTH_TOKEN/ADO_PAT for envvar authentication.");
      }
      return token;
    }
    if (authenticationType === "clientsecret") {
      if (!clientSecretTokenProvider) {
        throw new Error("Client secret authentication requires ADO_TENANT_ID, ADO_CLIENT_ID, and ADO_CLIENT_SECRET.");
      }
      return clientSecretTokenProvider();
    }
    if (authenticationType === "pat") {
      const token = resolvePatToken(extra?.authInfo?.token, getEnvValue(env, "ADO_MCP_AUTH_TOKEN"), getEnvValue(env, "ADO_PAT"));
      if (token) {
        return token;
      }
      throw new Error("Missing MCP Bearer token and ADO_MCP_AUTH_TOKEN/ADO_PAT env vars for PAT authentication.");
    }
    const tokenFromRequest = extra?.authInfo?.token;
    if (tokenFromRequest) {
      return tokenFromRequest;
    }
    throw new Error("Missing authorization token.");
  };

  const createConnection = async (): Promise<WorkerConnection> => {
    const userAgentComposer = new UserAgentComposer(packageVersion);
    const connectionProvider: ConnectionProvider = async (extra?: McpRequestExtra) => {
      const accessToken = await tokenProvider(extra);
      const authHandler = authScheme === "pat" ? getPersonalAccessTokenHandler(accessToken) : getBearerHandler(accessToken);
      return new WebApi(`https://dev.azure.com/${orgName}`, authHandler, undefined, {
        productName: "AzureDevOps.MCP",
        productVersion: packageVersion,
        userAgent: userAgentComposer.userAgent,
      });
    };

    const server = new McpServer({
      name: "Azure DevOps MCP Server",
      version: packageVersion,
      icons: [
        {
          src: "https://cdn.vsassets.io/content/icons/favicon.ico",
        },
      ],
    });

    server.server.oninitialized = () => {
      userAgentComposer.appendMcpClientInfo(server.server.getClientVersion());
    };

    configureAllTools(server, tokenProvider, connectionProvider, () => userAgentComposer.userAgent, new Set(["work-items", "wiki"]), authScheme);

    const transport = new StreamableHttpFetchTransport({
      sessionIdGenerator: !oauth && getEnvValue(env, "MCP_STATEFUL") === "true" ? () => crypto.randomUUID() : undefined,
      enableJsonResponse: !!oauth || getEnvValue(env, "MCP_ENABLE_JSON_RESPONSE") === "true",
      allowedOrigins: parseCsv(getEnvValue(env, "MCP_ALLOWED_ORIGINS")),
      allowedHosts: parseCsv(getEnvValue(env, "MCP_ALLOWED_HOSTS")),
      enableDnsRebindingProtection: getEnvValue(env, "MCP_ENABLE_DNS_REBINDING_PROTECTION") === "true",
    });

    await server.connect(transport);
    return { server, transport };
  };

  const state = { connection: oauth ? undefined : await createConnection(), createConnection, oauth, authenticationType, path };
  cachedStates.set(env, state);
  logger.info("Cloudflare MCP worker initialized", {
    organization: orgName,
    auth: authenticationType,
    path,
  });
  return state;
}

export default {
  async fetch(request: Request, env: Env, ctx?: Parameters<OAuthBroker["handle"]>[1]): Promise<Response> {
    const url = new URL(request.url);
    let broker: OAuthBroker | undefined;
    if (env.MCP_OAUTH_ISSUER) {
      if (!oauthBrokers.has(env))
        oauthBrokers.set(
          env,
          import("./shared/oauth-broker.js").then(({ OAuthBroker }) => new OAuthBroker(env))
        );
      broker = await oauthBrokers.get(env);
      if (broker?.matches(url.pathname)) return broker.handle(request, ctx);
    }
    if (env.MARKETING_MCP_PUBLIC_URL) {
      if (!marketingEndpoints.has(env)) {
        const reserved = [env.MCP_HTTP_PATH ?? "/mcp", env.TODO_MCP_PUBLIC_URL ? new URL(env.TODO_MCP_PUBLIC_URL).pathname : "/todo/mcp"];
        for (const publicUrl of [env.CANNY_MCP_PUBLIC_URL, env.KNOWLEDGE_MCP_PUBLIC_URL]) {
          if (publicUrl) reserved.push(new URL(publicUrl).pathname);
        }
        marketingEndpoints.set(env, createMarketingEndpoint(env, reserved, broker?.getResource(env.MARKETING_MCP_PUBLIC_URL)));
      }
      const marketing = marketingEndpoints.get(env);
      if (marketing?.matches(url.pathname)) return marketing.handle(request);
    }
    if (!todoEndpoints.has(env)) todoEndpoints.set(env, createTodoEndpoint(env, env.MCP_HTTP_PATH ?? "/mcp", broker?.getResource(env.TODO_MCP_PUBLIC_URL)));
    const todo = todoEndpoints.get(env);
    if (todo?.matches(url.pathname)) return todo.handle(request);
    if (!cannyEndpoints.has(env))
      cannyEndpoints.set(
        env,
        createCannyEndpoint(
          env,
          [env.MCP_HTTP_PATH ?? "/mcp", ...(env.TODO_MCP_PUBLIC_URL ? [new URL(env.TODO_MCP_PUBLIC_URL).pathname] : ["/todo/mcp"])],
          broker?.getResource(env.CANNY_MCP_PUBLIC_URL)
        )
      );
    const canny = cannyEndpoints.get(env);
    if (canny?.matches(url.pathname)) return canny.handle(request);
    if (env.KNOWLEDGE_MCP_PUBLIC_URL) {
      if (!knowledgeEndpoints.has(env)) knowledgeEndpoints.set(env, createKnowledgeEndpoint(env, broker?.getResource(env.KNOWLEDGE_MCP_PUBLIC_URL)));
      const knowledge = knowledgeEndpoints.get(env);
      if (knowledge?.matches(url.pathname)) return knowledge.handle(request);
    }
    const state = await initWorker(env, broker);
    const metadata = state.oauth?.metadata(url.pathname, request.method);
    if (metadata) return metadata;
    if (url.pathname !== state.path) {
      return new Response("Not Found", { status: 404 });
    }

    try {
      if (state.oauth) {
        const result = await state.oauth.authenticate(request.headers.get("authorization"));
        if (result.response) return result.response;
        if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
        const { server, transport } = await state.createConnection();
        try {
          return await transport.handleRequest(request, result.authInfo);
        } finally {
          await server.close();
        }
      }
      const queryPat = getPatTokenFromUrl(url);
      if (!state.connection) throw new Error("No HTTP transport is configured.");
      return await state.connection.transport.handleRequest(request, queryPat ? createPatAuthInfo(queryPat) : undefined);
    } catch (error) {
      logger.error("HTTP transport error", error);
      return new Response("Internal Server Error", { status: 500 });
    }
  },
};
