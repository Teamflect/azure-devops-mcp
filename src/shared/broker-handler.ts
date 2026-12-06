// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { RemoteAuthorization } from "../shared/remote-oauth.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

export function createBrokerHandler(
  resource: URL,
  origins: string | undefined,
  oauth: RemoteAuthorization | undefined,
  deniedCode: string,
  createServer: (auth: AuthInfo, oauth: RemoteAuthorization) => McpServer | Response
): (request: Request) => Promise<Response> {
  const allowedOrigins = new Set([
    resource.origin,
    ...(origins
      ?.split(",")
      .map((value) => value.trim())
      .filter(Boolean) ?? []),
  ]);
  return async (request) => {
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
      if (authorization.authInfo.extra?.organizationMember !== true) return decorate(Response.json({ error: deniedCode }, { status: 403 }));
      if (request.method !== "POST") return decorate(new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST, OPTIONS" } }));
      const server = createServer(authorization.authInfo, oauth);
      if (server instanceof Response) return decorate(server);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      try {
        await server.connect(transport);
        return decorate(await transport.handleRequest(request, { authInfo: authorization.authInfo }));
      } finally {
        await server.close();
      }
    } catch {
      console.error("Broker MCP request failed.");
      return decorate(Response.json({ error: "internal_server_error" }, { status: 500 }));
    }
  };
}
