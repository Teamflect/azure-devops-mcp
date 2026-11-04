// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { isInternalEntraIdentity } from "./entra-identity.js";

export interface RemoteOAuthOptions {
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
  resourceUrl?: string;
  scope?: string;
  downstream?: "azure-devops" | "graph";
}

export type AuthResult = { authInfo: AuthInfo; response?: never } | { response: Response; authInfo?: never };

export interface RemoteAuthorization {
  readonly resource: URL;
  metadata(pathname: string, method: string): Response | undefined;
  authenticate(authorization: string | null | undefined): Promise<AuthResult>;
  getDownstreamToken(authInfo?: AuthInfo): Promise<string>;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Single-tenant Entra resource server, with separate delegated downstream tokens. */
export class RemoteOAuth {
  readonly resource: URL;
  readonly issuer: string;
  readonly scope: string;
  readonly metadataUrl: URL;
  private readonly keySet: JWTVerifyGetKey;
  private readonly fetchToken: typeof fetch;
  private readonly tokens = new WeakMap<AuthInfo, Promise<string> | undefined>();
  private readonly tenantId: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly downstream: "azure-devops" | "graph";

  constructor(options: RemoteOAuthOptions, dependencies: { keySet?: JWTVerifyGetKey; fetch?: typeof fetch } = {}) {
    if (!options.tenantId || !uuid.test(options.tenantId) || !options.clientId || !uuid.test(options.clientId) || !options.clientSecret?.trim() || !options.resourceUrl) {
      throw new Error("OAuth requires a tenant GUID, MCP API client GUID, client secret, and a public HTTPS MCP endpoint URL.");
    }
    this.resource = new URL(options.resourceUrl);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(this.resource.hostname);
    if ((this.resource.protocol !== "https:" && !(this.resource.protocol === "http:" && loopback)) || this.resource.username || this.resource.password || this.resource.search || this.resource.hash) {
      throw new Error("MCP_PUBLIC_URL must be an HTTPS URL without credentials, query parameters, or a fragment (HTTP is allowed on loopback for development).");
    }
    this.scope = options.scope ?? "access_as_user";
    if (!/^[a-zA-Z0-9_.-]+$/.test(this.scope)) {
      throw new Error("MCP_OAUTH_SCOPE must be a single scope name, such as access_as_user.");
    }
    this.tenantId = options.tenantId.toLowerCase();
    this.clientId = options.clientId.toLowerCase();
    this.clientSecret = options.clientSecret;
    this.downstream = options.downstream ?? "azure-devops";
    this.issuer = `https://login.microsoftonline.com/${this.tenantId}/v2.0`;
    this.metadataUrl = new URL(`/.well-known/oauth-protected-resource${this.resource.pathname === "/" ? "" : this.resource.pathname}`, this.resource);
    this.keySet = dependencies.keySet ?? createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${this.tenantId}/discovery/v2.0/keys`));
    this.fetchToken = dependencies.fetch ?? fetch;
  }

  get qualifiedScope(): string {
    return `${this.resource.href.replace(/\/$/, "")}/${this.scope}`;
  }

  metadata(pathname: string, method: string): Response | undefined {
    if (pathname !== this.metadataUrl.pathname && pathname !== "/.well-known/oauth-protected-resource") {
      return undefined;
    }
    const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS" };
    if (method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD, OPTIONS" } });
    return new Response(
      method === "HEAD"
        ? null
        : JSON.stringify({
            resource: this.resource.href,
            authorization_servers: [this.issuer],
            scopes_supported: [this.qualifiedScope],
            bearer_methods_supported: ["header"],
          }),
      { headers: { ...headers, "Content-Type": "application/json" } }
    );
  }

  private challenge(status: number, error?: string): Response {
    const challenge = `Bearer resource_metadata="${this.metadataUrl.href}", scope="${this.qualifiedScope}"${error ? `, error="${error}"` : ""}`;
    return Response.json({ error: error ?? "unauthorized" }, { status, headers: { "WWW-Authenticate": challenge, "Cache-Control": "no-store" } });
  }

  async authenticate(authorization: string | null | undefined): Promise<AuthResult> {
    if (!authorization) return { response: this.challenge(401) };
    const match = /^Bearer ([^\s,]+)$/i.exec(authorization);
    if (!match) return { response: this.challenge(401, "invalid_token") };
    try {
      const { payload } = await jwtVerify(match[1], this.keySet, {
        issuer: this.issuer,
        audience: this.clientId,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "iat", "sub", "tid", "oid", "azp"],
      });
      if (payload.ver !== "2.0" || payload.tid !== this.tenantId || typeof payload.oid !== "string" || !payload.oid || typeof payload.azp !== "string" || !payload.azp) {
        return { response: this.challenge(401, "invalid_token") };
      }
      if (!isInternalEntraIdentity(payload, this.tenantId)) return { response: this.challenge(403, "access_denied") };
      const scopes = typeof payload.scp === "string" ? payload.scp.split(" ").filter(Boolean) : [];
      if (!scopes.includes(this.scope)) return { response: this.challenge(403, "insufficient_scope") };
      const authInfo: AuthInfo = {
        token: match[1],
        clientId: payload.azp,
        scopes,
        expiresAt: payload.exp,
        extra: { tenantId: this.tenantId, subject: payload.oid },
      };
      this.tokens.set(authInfo, undefined);
      return { authInfo };
    } catch {
      return { response: this.challenge(401, "invalid_token") };
    }
  }

  async getAzureDevOpsToken(authInfo?: AuthInfo): Promise<string> {
    return this.getDownstreamToken(authInfo);
  }

  async getDownstreamToken(authInfo?: AuthInfo): Promise<string> {
    // Accept only auth contexts created by this verifier; never fall back to a shared PAT.
    if (!authInfo || !this.tokens.has(authInfo) || !authInfo.expiresAt || authInfo.expiresAt <= Date.now() / 1000) {
      throw new Error("A valid Microsoft OAuth sign-in is required.");
    }
    let token = this.tokens.get(authInfo);
    if (!token) {
      token = this.exchangeToken(authInfo.token);
      this.tokens.set(authInfo, token);
    }
    return token;
  }

  private async exchangeToken(assertion: string): Promise<string> {
    const fetchToken = this.fetchToken;
    const response = await fetchToken(`https://login.microsoftonline.com/${this.tenantId}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        client_id: this.clientId,
        client_secret: this.clientSecret,
        assertion,
        requested_token_use: "on_behalf_of",
        scope: this.downstream === "graph" ? "https://graph.microsoft.com/.default" : "499b84ac-1321-427f-aa17-267ca6975798/.default",
      }).toString(),
      signal: AbortSignal.timeout(15_000),
      redirect: "manual",
    });
    if (response.status >= 300 && response.status < 400) throw new Error("Microsoft returned an unexpected token endpoint redirect.");
    const payload: unknown = await response.json();
    if (!response.ok || !payload || typeof payload !== "object" || !("access_token" in payload) || typeof payload.access_token !== "string" || !payload.access_token) {
      const api = this.downstream === "graph" ? "Microsoft Graph" : "Azure DevOps";
      throw new Error(`Microsoft could not authorize delegated ${api} access. Check the MCP app's ${api} delegated permissions and admin consent, then reconnect.`);
    }
    return payload.access_token;
  }
}
