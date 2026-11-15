// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { RemoteOAuth, type RemoteAuthorization } from "../shared/remote-oauth.js";
import { GraphClient } from "./graph.js";
import { createTodoServer } from "./tools.js";

export interface Env {
  ENTRA_TENANT_ID?: string;
  ENTRA_CLIENT_ID?: string;
  ENTRA_CLIENT_SECRET?: string;
  MCP_PUBLIC_URL?: string;
  MCP_OAUTH_SCOPE?: string;
  MCP_ALLOWED_ORIGINS?: string;
}

export function createHandler(env: Env, dependencies: { oauth?: RemoteAuthorization; fetchGraph?: typeof fetch } = {}): (request: Request) => Promise<Response> {
  const oauth =
    dependencies.oauth ??
    new RemoteOAuth({
      downstream: "graph",
      tenantId: env.ENTRA_TENANT_ID,
      clientId: env.ENTRA_CLIENT_ID,
      clientSecret: env.ENTRA_CLIENT_SECRET,
      resourceUrl: env.MCP_PUBLIC_URL,
      scope: env.MCP_OAUTH_SCOPE,
    });
  if (oauth.resource.pathname.startsWith("/.well-known/")) throw new Error("The MCP endpoint path must not overlap OAuth discovery.");
  const origins = new Set([
    oauth.resource.origin,
    ...(env.MCP_ALLOWED_ORIGINS?.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean) ?? []),
  ]);
  return async (request) => {
    const url = new URL(request.url);
    const metadata = oauth.metadata(url.pathname, request.method);
    if (metadata) return metadata;
    if (url.pathname !== oauth.resource.pathname) return new Response("Not Found", { status: 404 });
    const origin = request.headers.get("origin");
    if (origin && !origins.has(origin)) return new Response("Origin is not allowed", { status: 403 });
    const cors = new Headers({ "Cache-Control": "no-store" });
    if (origin) {
      cors.set("Access-Control-Allow-Origin", origin);
      cors.set("Access-Control-Expose-Headers", "WWW-Authenticate, mcp-protocol-version");
      cors.set("Vary", "Origin");
    }
    const decorate = (response: Response): Response => {
      const headers = new Headers(response.headers);
      cors.forEach((value, key) => headers.set(key, value));
      return new Response(response.body, { status: response.status, headers });
    };
    if (request.method === "OPTIONS")
      return decorate(
        new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version",
          },
        })
      );
    try {
      const authorization = await oauth.authenticate(request.headers.get("authorization"));
      if (authorization.response) return decorate(authorization.response);
      if (request.method !== "POST")
        return decorate(
          new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "POST, OPTIONS" },
          })
        );
      // Broker auth exposes objectId; direct Entra auth stores the verified oid as subject.
      const userId = authorization.authInfo.extra?.objectId ?? authorization.authInfo.extra?.subject;
      const graph = new GraphClient(() => oauth.getDownstreamToken(authorization.authInfo), dependencies.fetchGraph, typeof userId === "string" ? userId : undefined);
      const server = createTodoServer(graph);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      try {
        await server.connect(transport);
        return decorate(
          await transport.handleRequest(request, {
            authInfo: authorization.authInfo,
          })
        );
      } finally {
        await server.close();
      }
    } catch {
      console.error("To Do MCP request failed; no request body or credentials were logged.");
      return decorate(Response.json({ error: "internal_server_error" }, { status: 500 }));
    }
  };
}
