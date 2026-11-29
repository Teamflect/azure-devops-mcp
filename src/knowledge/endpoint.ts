// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { RemoteAuthorization } from "../shared/remote-oauth.js";
import { KnowledgeClient, createKnowledgeServer } from "./restored.js";

export interface KnowledgeEnv {
  KNOWLEDGE_MCP_PUBLIC_URL?: string;
  KNOWLEDGE_MCP_OAUTH_SCOPE?: string;
  KNOWLEDGE_MCP_ALLOWED_ORIGINS?: string;
  KNOWLEDGE_RECEIPTS?: unknown;
  MCP_HTTP_PATH?: string;
  TODO_MCP_PUBLIC_URL?: string;
  CANNY_MCP_PUBLIC_URL?: string;
}

// Preserve the deployed endpoint's authenticated, stateless transport and origin checks.
export function createKnowledgeEndpoint(env: KnowledgeEnv, oauth?: RemoteAuthorization, fetchSharePoint?: typeof fetch) {
  if (!env.KNOWLEDGE_MCP_PUBLIC_URL) return;
  const resource = new URL(env.KNOWLEDGE_MCP_PUBLIC_URL);
  const reserved = [
    env.MCP_HTTP_PATH ?? "/mcp",
    ...(env.TODO_MCP_PUBLIC_URL ? [new URL(env.TODO_MCP_PUBLIC_URL).pathname] : []),
    ...(env.CANNY_MCP_PUBLIC_URL ? [new URL(env.CANNY_MCP_PUBLIC_URL).pathname] : []),
  ];
  if (
    resource.username ||
    resource.password ||
    resource.search ||
    resource.hash ||
    resource.protocol !== "https:" ||
    reserved.includes(resource.pathname) ||
    resource.pathname === "/" ||
    /^\/(?:\.well-known\/|oauth|authorize$)/.test(resource.pathname) ||
    (oauth && oauth.resource.href !== resource.href)
  )
    throw new Error("Configure a distinct HTTPS Knowledge MCP resource on the broker.");
  const metadataPath = "/.well-known/oauth-protected-resource" + resource.pathname;
  const allowedOrigins = new Set([
    resource.origin,
    ...(env.KNOWLEDGE_MCP_ALLOWED_ORIGINS?.split(",")
      .map((value) => value.trim())
      .filter(Boolean) ?? []),
  ]);
  return {
    matches: (path: string) => path === resource.pathname || path === metadataPath,
    handle: async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      const metadata = oauth?.metadata(path, request.method);
      if (metadata) return metadata;
      if (path !== resource.pathname) return new Response("Not Found", { status: 404 });
      const origin = request.headers.get("origin");
      if (origin && !allowedOrigins.has(origin)) return new Response("Origin is not allowed", { status: 403 });
      const decorate = (response: Response) => {
        const headers = new Headers(response.headers);
        headers.set("Cache-Control", "no-store");
        if (origin) {
          headers.set("Access-Control-Allow-Origin", origin);
          headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, mcp-protocol-version");
          headers.append("Vary", "Origin");
        }
        return new Response(response.body, { status: response.status, headers });
      };
      if (request.method === "OPTIONS")
        return decorate(
          new Response(null, { status: 204, headers: { "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version" } })
        );
      if (!oauth) return decorate(Response.json({ error: "oauth_broker_required" }, { status: 503 }));
      try {
        const authorization = await oauth.authenticate(request.headers.get("authorization"));
        if (authorization.response) return decorate(authorization.response);
        const subject = authorization.authInfo.extra?.subject;
        if (authorization.authInfo.extra?.organizationMember !== true || typeof subject !== "string" || !subject) return decorate(Response.json({ error: "knowledge_access_denied" }, { status: 403 }));
        if (request.method !== "POST") return decorate(new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST, OPTIONS" } }));
        const server = createKnowledgeServer(new KnowledgeClient(() => oauth.getDownstreamToken(authorization.authInfo), fetchSharePoint), env.KNOWLEDGE_RECEIPTS, subject);
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        try {
          await server.connect(transport);
          return decorate(await transport.handleRequest(request, { authInfo: authorization.authInfo }));
        } finally {
          await server.close();
        }
      } catch {
        console.error("Knowledge MCP request failed.");
        return decorate(Response.json({ error: "internal_server_error" }, { status: 500 }));
      }
    },
  };
}
