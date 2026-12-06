// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createBrokerHandler } from "../shared/broker-handler.js";
import type { RemoteAuthorization } from "../shared/remote-oauth.js";
import { createMarketingServer, type MarketingInsights } from "./tools.js";

export interface MarketingEnv {
  MARKETING_MCP_PUBLIC_URL?: string;
  MARKETING_MCP_ALLOWED_ORIGINS?: string;
  MARKETING_INSIGHTS?: MarketingInsights;
}

export function createMarketingEndpoint(env: MarketingEnv, reservedPaths: string[], oauth?: RemoteAuthorization) {
  if (!env.MARKETING_MCP_PUBLIC_URL) return;
  const resource = new URL(env.MARKETING_MCP_PUBLIC_URL);
  if (
    resource.protocol !== "https:" ||
    resource.username ||
    resource.password ||
    resource.search ||
    resource.hash ||
    reservedPaths.includes(resource.pathname) ||
    resource.pathname === "/" ||
    /^\/(?:\.well-known\/|oauth|authorize$)/.test(resource.pathname) ||
    (oauth && oauth.resource.href !== resource.href)
  )
    throw new Error("Configure a distinct HTTPS Marketing Insights MCP resource on the broker.");

  const metadataPath = "/.well-known/oauth-protected-resource" + resource.pathname;
  return {
    matches: (path: string) => path === resource.pathname || path === metadataPath,
    handle: createBrokerHandler(resource, env.MARKETING_MCP_ALLOWED_ORIGINS, oauth, "marketing_access_denied", () => {
      if (!env.MARKETING_INSIGHTS) return Response.json({ error: "marketing_insights_not_configured" }, { status: 503 });
      return createMarketingServer(env.MARKETING_INSIGHTS);
    }),
  };
}
