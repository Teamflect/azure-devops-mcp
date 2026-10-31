// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHandler } from "./handler.js";
import type { RemoteAuthorization } from "../shared/remote-oauth.js";

export interface TodoEnv {
  TODO_ENTRA_TENANT_ID?: string;
  TODO_ENTRA_CLIENT_ID?: string;
  TODO_ENTRA_CLIENT_SECRET?: string;
  TODO_MCP_PUBLIC_URL?: string;
  TODO_MCP_OAUTH_SCOPE?: string;
  TODO_MCP_ALLOWED_ORIGINS?: string;
}

export function createTodoEndpoint(env: TodoEnv, devopsPath = "/mcp", oauth?: RemoteAuthorization) {
  if (!env.TODO_MCP_PUBLIC_URL) return undefined;
  const resource = new URL(env.TODO_MCP_PUBLIC_URL);
  if (resource.pathname === devopsPath || resource.pathname.startsWith("/.well-known/")) {
    throw new Error("TODO_MCP_PUBLIC_URL must use a separate endpoint path from Azure DevOps, such as /todo/mcp.");
  }
  const metadataPath = `/.well-known/oauth-protected-resource${resource.pathname === "/" ? "" : resource.pathname}`;
  if (metadataPath === "/.well-known/oauth-protected-resource") throw new Error("To Do must use a named endpoint path, such as /todo/mcp.");
  const handle = createHandler(
    {
      ENTRA_TENANT_ID: env.TODO_ENTRA_TENANT_ID,
      ENTRA_CLIENT_ID: env.TODO_ENTRA_CLIENT_ID,
      ENTRA_CLIENT_SECRET: env.TODO_ENTRA_CLIENT_SECRET,
      MCP_PUBLIC_URL: env.TODO_MCP_PUBLIC_URL,
      MCP_OAUTH_SCOPE: env.TODO_MCP_OAUTH_SCOPE,
      MCP_ALLOWED_ORIGINS: env.TODO_MCP_ALLOWED_ORIGINS,
    },
    { oauth }
  );
  return { matches: (pathname: string) => pathname === resource.pathname || pathname === metadataPath, handle };
}
