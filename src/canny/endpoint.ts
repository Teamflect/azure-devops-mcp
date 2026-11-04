// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { RemoteAuthorization } from "../shared/remote-oauth.js";
import { createCannyHandler } from "./handler.js";

export interface CannyEnv {
  CANNY_API_KEY?: string;
  CANNY_MCP_PUBLIC_URL?: string;
  CANNY_MCP_OAUTH_SCOPE?: string;
  CANNY_MCP_ALLOWED_ORIGINS?: string;
  CANNY_MCP_ENABLE_WRITES?: string;
}

export function createCannyEndpoint(env: CannyEnv, reservedPaths: string[] = ["/mcp", "/todo/mcp"], oauth?: RemoteAuthorization) {
  if (!env.CANNY_MCP_PUBLIC_URL) return undefined;
  const resource = new URL(env.CANNY_MCP_PUBLIC_URL);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(resource.hostname);
  if ((resource.protocol !== "https:" && !(resource.protocol === "http:" && loopback)) || resource.username || resource.password || resource.search || resource.hash)
    throw new Error("CANNY_MCP_PUBLIC_URL must be a public HTTPS endpoint without credentials, query or fragment.");
  if (
    resource.pathname === "/" ||
    reservedPaths.includes(resource.pathname) ||
    resource.pathname.startsWith("/.well-known/") ||
    resource.pathname.startsWith("/oauth") ||
    resource.pathname === "/authorize"
  )
    throw new Error("CANNY_MCP_PUBLIC_URL must use a separate endpoint path, such as /canny/mcp.");
  if (oauth && oauth.resource.href !== resource.href) throw new Error("Canny OAuth resource must match CANNY_MCP_PUBLIC_URL.");
  const metadataPath = `/.well-known/oauth-protected-resource${resource.pathname}`;
  return {
    matches: (pathname: string) => pathname === resource.pathname || pathname === metadataPath,
    handle: createCannyHandler(env, oauth),
  };
}
