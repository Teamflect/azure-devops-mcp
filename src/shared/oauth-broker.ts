// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { OAuthAuthorizationServer, AuthorizationError, CimdFetchError, OAuthError, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import type { AuthRequest, ConsentDescription, TokenExchangeCallbackOptions } from "@cloudflare/workers-oauth-provider";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTVerifyGetKey, JWTPayload } from "jose";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { RemoteOAuth, type AuthResult, type RemoteAuthorization } from "./remote-oauth.js";
import { isInternalEntraIdentity } from "./entra-identity.js";

import { sharePointScope } from "../knowledge/restored.js";

export interface BrokerEnv {
  KNOWLEDGE_MCP_PUBLIC_URL?: string;
  KNOWLEDGE_MCP_OAUTH_SCOPE?: string;
  MCP_OAUTH_ISSUER?: string;
  OAUTH_KV?: unknown;
  ADO_AUTH_TYPE?: string;
  ADO_TENANT_ID?: string;
  ADO_CLIENT_ID?: string;
  ADO_CLIENT_SECRET?: string;
  MCP_PUBLIC_URL?: string;
  MCP_OAUTH_SCOPE?: string;
  TODO_MCP_PUBLIC_URL?: string;
  TODO_MCP_OAUTH_SCOPE?: string;
  CANNY_MCP_PUBLIC_URL?: string;
  CANNY_MCP_OAUTH_SCOPE?: string;
  MARKETING_MCP_PUBLIC_URL?: string;
  MARKETING_MCP_OAUTH_SCOPE?: string;
}

interface Resource {
  url: URL;
  scope: string;
  upstreamScope?: string;
  label: string;
}

interface MicrosoftTokens {
  userId: string;
  resource: string;
  accessToken?: string;
  organizationMember?: boolean;
  refreshToken: string;
  expiresAt: number;
}

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const noStore = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

type CallbackStage = "browser_state" | "microsoft_token" | "microsoft_identity" | "token_storage" | "client_callback";

class CallbackFailure extends Error {
  constructor(
    readonly reference: string,
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}

async function callbackStep<T>(stage: CallbackStage, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof CallbackFailure) throw error;
    let reference: string = stage;
    let message = "Connection could not be completed. Start connecting again from your application.";
    if (stage === "browser_state" && error instanceof AuthorizationError) {
      const states: Record<string, string> = {
        "Missing state parameter": "state_missing",
        "This authorization was not started in this browser; start again": "browser_cookie_missing",
        "This authorization belongs to a different browser session; start again": "browser_cookie_mismatch",
        "This authorization expired or was already used; start again": "state_expired_or_used",
      };
      reference = states[error.description] ?? "browser_state_invalid";
    }
    if (stage === "microsoft_token" && error instanceof OAuthError && error.options.internal?.category === "microsoft-token") {
      reference = error.options.internal.reason;
      message = "Microsoft rejected the sign-in token exchange. The server's Microsoft configuration may need attention.";
    }
    const expected = error instanceof AuthorizationError || error instanceof OAuthError || error instanceof CimdFetchError;
    throw new CallbackFailure(reference, message, expected ? 400 : 503);
  }
}

function consentPage(details: ConsentDescription, handle: string, resource: Resource): string {
  const publisher = details.clientDomain ? `Published by ${escapeHtml(details.clientDomain)}.` : "This application's name is supplied by the application.";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect Teamflect MCP</title>
<body><main><h1>Connect ${escapeHtml(details.clientName)}?</h1><p>${publisher}</p><p>Allow this application to ${escapeHtml(resource.label)} using your Microsoft work account.</p>
<p>Access will be returned to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>${details.redirectIsLoopback ? "<p>Continue only if you started connecting an app on this computer.</p>" : ""}
<form method="post"><input type="hidden" name="handle" value="${escapeHtml(handle)}"><button name="decision" value="approve">Continue with Microsoft</button> <button name="decision" value="deny">Cancel</button></form></main></body></html>`;
}

/** One Entra registration upstream; automatic MCP client registration downstream. */
export class OAuthBroker {
  readonly issuer: string;
  readonly callback: string;
  private readonly resources: Resource[];
  private readonly server: OAuthAuthorizationServer<BrokerEnv>;
  private readonly keySet: JWTVerifyGetKey;
  private readonly fetchMicrosoft: typeof fetch;
  private readonly tenant: string;
  private readonly client: string;
  private readonly secret: string;
  private readonly consentSecret: Promise<string>;
  private readonly bridges = new Map<string, RemoteAuthorization>();

  constructor(
    private readonly env: BrokerEnv,
    dependencies: { keySet?: JWTVerifyGetKey; fetch?: typeof fetch } = {}
  ) {
    if (!env.MCP_OAUTH_ISSUER || !env.OAUTH_KV || env.ADO_AUTH_TYPE !== "oauth") throw new Error("OAuth broker requires MCP_OAUTH_ISSUER, an OAUTH_KV binding and ADO_AUTH_TYPE=oauth.");
    const base = new URL(env.MCP_OAUTH_ISSUER);
    this.issuer = base.origin;
    if (base.href !== `${this.issuer}/`) throw new Error("MCP_OAUTH_ISSUER must be the public HTTPS origin, without a path.");
    this.callback = new URL("/oauth/callback", base).href;
    this.tenant = env.ADO_TENANT_ID?.toLowerCase() ?? "";
    this.client = env.ADO_CLIENT_ID?.toLowerCase() ?? "";
    this.secret = env.ADO_CLIENT_SECRET ?? "";
    this.consentSecret = crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(`mcp-consent:${this.secret}`))
      .then((bytes) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join(""));
    this.resources = [];
    const add = (url: string | undefined, scope: string, upstreamScope: string | undefined, label: string) => {
      if (!url) return;
      // Reuse the strict endpoint/tenant/application configuration checks, not OBO.
      const checked = new RemoteOAuth({ tenantId: this.tenant, clientId: this.client, clientSecret: this.secret, resourceUrl: url, scope });
      if (
        checked.resource.origin !== this.issuer ||
        checked.resource.pathname === "/" ||
        checked.resource.pathname.startsWith("/.well-known/") ||
        checked.resource.pathname.startsWith("/oauth") ||
        checked.resource.pathname === "/authorize" ||
        this.resources.some((resource) => resource.url.href === checked.resource.href)
      )
        throw new Error("Broker resources must use distinct MCP paths on MCP_OAUTH_ISSUER.");
      this.resources.push({ url: checked.resource, scope, upstreamScope, label });
    };
    add(env.MCP_PUBLIC_URL, env.MCP_OAUTH_SCOPE ?? "devops.access", "499b84ac-1321-427f-aa17-267ca6975798/.default", "read and update Azure DevOps work items and wiki pages");
    add(env.TODO_MCP_PUBLIC_URL, env.TODO_MCP_OAUTH_SCOPE ?? "todo.access", "https://graph.microsoft.com/Tasks.ReadWrite", "read and update your Microsoft To Do lists and tasks");
    // Canny uses the server's workspace key; Microsoft is only the identity provider.
    add(
      env.CANNY_MCP_PUBLIC_URL,
      env.CANNY_MCP_OAUTH_SCOPE ?? "canny.access",
      undefined,
      "access the shared Canny workspace as a Teamflect work account within the server's configured write permissions"
    );
    add(
      env.KNOWLEDGE_MCP_PUBLIC_URL,
      env.KNOWLEDGE_MCP_OAUTH_SCOPE ?? "knowledge.access",
      sharePointScope,
      "read and publish Teamflect Knowledge pages and submit proposed updates to its review inbox"
    );
    add(env.MARKETING_MCP_PUBLIC_URL, env.MARKETING_MCP_OAUTH_SCOPE ?? "marketing.access", undefined, "read aggregate Teamflect Marketing Insights reports");
    if (!this.resources.length) throw new Error("Configure at least one MCP resource for the OAuth broker.");
    this.keySet = dependencies.keySet ?? createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${this.tenant}/discovery/v2.0/keys`));
    this.fetchMicrosoft = dependencies.fetch ?? fetch;
    this.server = new OAuthAuthorizationServer<BrokerEnv>({
      issuer: this.issuer,
      resources: this.resources.map((resource) => resource.url.href),
      scopesSupported: [...new Set(this.resources.map((resource) => resource.scope)), "offline_access"],
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      clientIdMetadataDocumentEnabled: true,
      tokenExchangeCallback: (options) => this.tokenExchange(options),
      accessTokenTTL: 3000,
    });
  }

  matches(path: string): boolean {
    return path === "/authorize" || path.startsWith("/oauth/") || path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration";
  }

  private resource(url: string | undefined): Resource {
    const resource = this.resources.find((entry) => entry.url.href === url);
    if (!resource) throw new OAuthError("invalid_target", { description: "Unknown MCP resource." });
    return resource;
  }

  async handle(request: Request, ctx: Parameters<OAuthAuthorizationServer<BrokerEnv>["fetch"]>[2]): Promise<Response> {
    const path = new URL(request.url).pathname;
    try {
      if (path === "/authorize") return await this.authorize(request);
      if (path === "/oauth/callback") {
        if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
        return await this.finish(request);
      }
      return await this.server.fetch(request, this.env, ctx);
    } catch (error) {
      if (error instanceof CallbackFailure) {
        // These references contain only fixed stage names and optional numeric AADSTS codes.
        console.warn(JSON.stringify({ event: "oauth_callback_failed", reference: error.reference }));
        return new Response(`${error.message}\nReference: ${error.reference}`, { status: error.status, headers: { ...noStore, "Content-Type": "text/plain; charset=utf-8" } });
      }
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError || error instanceof CimdFetchError || error instanceof OAuthError)
        return new Response("Connection could not be completed. Start connecting again from your application.", { status: 400, headers: noStore });
      // Do not log Microsoft errors, callback URLs, request bodies or credentials.
      console.error("MCP OAuth connection failed.");
      return new Response("The sign-in service is temporarily unavailable. Please try again.", { status: 503, headers: noStore });
    }
  }

  private async authorize(request: Request): Promise<Response> {
    const oauth = this.server.getOAuthApi(this.env);
    if (request.method === "GET") {
      const parsed = await oauth.parseAuthRequest(request);
      const resource = this.resource(parsed.resource);
      if (!parsed.scope.length) parsed.scope = [resource.scope, "offline_access"];
      if (!parsed.scope.includes(resource.scope) || parsed.scope.some((scope) => scope !== resource.scope && scope !== "offline_access"))
        return Response.redirect(authorizationErrorRedirect(parsed, "invalid_scope"), 302);
      if (await oauth.isConsentRemembered(request, parsed, { secret: await this.consentSecret })) return this.begin(parsed);
      const details = await oauth.describeConsent(parsed);
      const consent = await oauth.beginConsent(parsed);
      consent.headers.set("Content-Type", "text/html; charset=utf-8");
      consent.headers.set("Referrer-Policy", "no-referrer");
      return new Response(consentPage(details, consent.handle, resource), { headers: consent.headers });
    }
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
    // The form carries an opaque browser-bound handle; all authorization data is recovered from encrypted storage.
    const body = await request.text();
    if (body.length > 4096) return new Response("Invalid request", { status: 413, headers: noStore });
    const form = new URLSearchParams(body);
    if (form.getAll("handle").length !== 1 || form.getAll("decision").length !== 1) return new Response("Invalid request", { status: 400, headers: noStore });
    if (form.get("decision") === "deny") {
      const denied = await oauth.denyConsent(request, form.get("handle") ?? "");
      return new Response(null, { status: 302, headers: denied.headers });
    }
    if (form.get("decision") !== "approve") return new Response("Invalid request", { status: 400, headers: noStore });
    const approved = await oauth.approveConsent(request, form.get("handle") ?? "", { remember: { secret: await this.consentSecret } });
    return this.begin(approved.request, approved.headers);
  }

  private async begin(request: AuthRequest, headers?: Headers): Promise<Response> {
    const resource = this.resource(request.resource);
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const nonce = crypto.randomUUID();
    const challenge = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const encoded = btoa(String.fromCharCode(...challenge))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const upstream = await this.server.getOAuthApi(this.env).beginUpstream(request, { data: { verifier, nonce }, headers });
    const authorize = new URL(`https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/authorize`);
    authorize.search = new URLSearchParams({
      client_id: this.client,
      redirect_uri: this.callback,
      response_type: "code",
      response_mode: "query",
      scope: ["openid", "profile", "offline_access", resource.upstreamScope].filter(Boolean).join(" "),
      state: upstream.state,
      nonce,
      code_challenge: encoded,
      code_challenge_method: "S256",
    }).toString();
    upstream.headers.set("Location", authorize.href);
    upstream.headers.set("Referrer-Policy", "no-referrer");
    return new Response(null, { status: 302, headers: upstream.headers });
  }

  private async finish(request: Request): Promise<Response> {
    const oauth = this.server.getOAuthApi(this.env);
    const original = await callbackStep("browser_state", () => oauth.finishUpstream<{ verifier: string; nonce: string }>(request));
    const params = new URL(request.url).searchParams;
    if (params.has("error")) {
      original.headers.set("Location", authorizationErrorRedirect(original.request, "access_denied"));
      return new Response(null, { status: 302, headers: original.headers });
    }
    if (params.getAll("code").length !== 1 || !params.get("code")) throw new OAuthError("invalid_grant", { description: "Microsoft sign-in is required." });
    const resource = this.resource(original.request.resource);
    const payload = await callbackStep("microsoft_token", () =>
      this.microsoft(
        new URLSearchParams({
          grant_type: "authorization_code",
          code: params.get("code") ?? "",
          redirect_uri: this.callback,
          code_verifier: original.data.verifier,
          scope: ["openid", "profile", "offline_access", resource.upstreamScope].filter(Boolean).join(" "),
        })
      )
    );
    if (typeof payload.id_token !== "string") throw new CallbackFailure("microsoft_identity_missing", "Microsoft did not return the required sign-in identity. Start connecting again.");
    let identity: JWTPayload;
    try {
      ({ payload: identity } = await jwtVerify(payload.id_token, this.keySet, {
        issuer: `https://login.microsoftonline.com/${this.tenant}/v2.0`,
        audience: this.client,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "iat", "sub", "tid", "oid", "nonce"],
      }));
    } catch {
      throw new CallbackFailure("microsoft_identity", "Microsoft's sign-in identity could not be verified. Start connecting again.");
    }
    if (identity.tid !== this.tenant || typeof identity.oid !== "string" || !identity.oid || identity.nonce !== original.data.nonce)
      throw new CallbackFailure("microsoft_identity", "Microsoft's sign-in identity could not be verified. Start connecting again.");
    if (!isInternalEntraIdentity(identity, this.tenant)) {
      original.headers.set("Location", authorizationErrorRedirect(original.request, "access_denied"));
      return new Response(null, { status: 302, headers: original.headers });
    }
    const tokens = await callbackStep("token_storage", async () => this.tokens(payload, encodeURIComponent(`${this.tenant}:${identity.oid}`), resource, undefined, identity));
    const { redirectTo } = await callbackStep("client_callback", () =>
      oauth.completeAuthorization({ request: original.request, userId: tokens.userId, metadata: {}, scope: original.request.scope, props: tokens })
    );
    original.headers.set("Location", redirectTo);
    original.headers.set("Referrer-Policy", "no-referrer");
    return new Response(null, { status: 302, headers: original.headers });
  }

  private async microsoft(params: URLSearchParams): Promise<Record<string, unknown>> {
    params.set("client_id", this.client);
    params.set("client_secret", this.secret);
    let response: Response;
    let payload: unknown;
    try {
      // Workers' native fetch rejects a class instance as its receiver.
      const fetchMicrosoft = this.fetchMicrosoft;
      response = await fetchMicrosoft(`https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status >= 300 && response.status < 400)
        throw new OAuthError("temporarily_unavailable", {
          description: "Microsoft returned an unexpected token endpoint redirect.",
          internal: { category: "microsoft-token", reason: "microsoft_token_redirect" },
        });
      payload = await response.json();
    } catch (error) {
      if (error instanceof OAuthError) throw error;
      throw new OAuthError("temporarily_unavailable", { description: "Microsoft sign-in is temporarily unavailable." });
    }
    if (!payload || typeof payload !== "object") throw new OAuthError("temporarily_unavailable", { description: "Microsoft sign-in is temporarily unavailable." });
    if (!response.ok) {
      const aadsts = Array.isArray((payload as Record<string, unknown>).error_codes)
        ? ((payload as Record<string, unknown>).error_codes as unknown[]).find((code) => typeof code === "number" && Number.isSafeInteger(code) && code > 0 && code < 10_000_000_000)
        : undefined;
      const internal = { category: "microsoft-token", reason: aadsts ? `microsoft_token_AADSTS${aadsts}` : "microsoft_token_rejected" };
      if ("error" in payload && ["invalid_grant", "interaction_required", "consent_required"].includes(String(payload.error)))
        throw new OAuthError("invalid_grant", { description: "Microsoft sign-in is required.", internal });
      throw new OAuthError("temporarily_unavailable", { description: "Microsoft sign-in is temporarily unavailable.", internal });
    }
    return payload as Record<string, unknown>;
  }

  private tokens(payload: Record<string, unknown>, userId: string, resource: Resource, refreshToken?: string, identity?: JWTPayload): MicrosoftTokens {
    if (
      resource.upstreamScope &&
      (typeof payload.access_token !== "string" ||
        !payload.access_token ||
        typeof payload.token_type !== "string" ||
        payload.token_type.toLowerCase() !== "bearer" ||
        typeof payload.expires_in !== "number" ||
        !Number.isFinite(payload.expires_in) ||
        payload.expires_in < 120)
    )
      throw new OAuthError("invalid_grant", { description: "Microsoft sign-in is required." });
    const refresh = typeof payload.refresh_token === "string" && payload.refresh_token ? payload.refresh_token : refreshToken;
    if (!refresh) throw new OAuthError("invalid_grant", { description: "Microsoft sign-in is required." });
    const expiresAt = resource.upstreamScope ? Math.floor(Date.now() / 1000) + (payload.expires_in as number) : identity?.exp;
    if (!expiresAt || expiresAt <= Date.now() / 1000 + 120) throw new OAuthError("invalid_grant", { description: "Microsoft sign-in is required." });
    if (!identity || !isInternalEntraIdentity(identity, this.tenant)) throw new OAuthError("invalid_grant", { description: "A Teamflect work account is required." });
    return {
      userId,
      resource: resource.url.href,
      ...(resource.upstreamScope ? { accessToken: payload.access_token as string } : {}),
      organizationMember: true,
      refreshToken: refresh,
      expiresAt,
    };
  }

  private async tokenExchange(options: TokenExchangeCallbackOptions<BrokerEnv>) {
    let props = options.props as MicrosoftTokens;
    if (props.resource !== options.resource || props.userId !== options.userId) throw new OAuthError("invalid_grant", { description: "Microsoft sign-in is required." });
    const resource = this.resource(options.resource);
    if (options.grantType === "refresh_token" || props.expiresAt <= Date.now() / 1000 + 120 || props.organizationMember !== true) {
      const payload = await this.microsoft(
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: props.refreshToken,
          scope: ["openid", "profile", "offline_access", resource.upstreamScope].filter(Boolean).join(" "),
        })
      );
      if (typeof payload.id_token !== "string") throw new OAuthError("invalid_grant", { description: "Microsoft sign-in is required." });
      let identity: JWTPayload;
      try {
        ({ payload: identity } = await jwtVerify(payload.id_token, this.keySet, {
          issuer: `https://login.microsoftonline.com/${this.tenant}/v2.0`,
          audience: this.client,
          algorithms: ["RS256"],
          requiredClaims: ["exp", "iat", "sub", "tid", "oid"],
        }));
        if (identity.tid !== this.tenant || typeof identity.oid !== "string" || encodeURIComponent(`${this.tenant}:${identity.oid}`) !== props.userId) throw new Error("Identity changed.");
      } catch {
        throw new OAuthError("invalid_grant", { description: "Microsoft sign-in is required." });
      }
      props = this.tokens(payload, props.userId, resource, props.refreshToken, identity);
    }
    return {
      newProps: props,
      accessTokenProps: {
        userId: props.userId,
        resource: props.resource,
        ...(resource.upstreamScope ? { accessToken: props.accessToken } : {}),
        organizationMember: props.organizationMember === true,
      },
      accessTokenTTL: Math.min(3000, Math.floor(props.expiresAt - Date.now() / 1000 - 60)),
    };
  }

  getResource(url: string | undefined): RemoteAuthorization | undefined {
    if (!url) return undefined;
    const resource = this.resource(url);
    const cached = this.bridges.get(url);
    if (cached) return cached;
    const metadataUrl = new URL(`/.well-known/oauth-protected-resource${resource.url.pathname}`, resource.url);
    const contexts = new WeakMap<AuthInfo, string>();
    const challenge = (status: number, error?: string) =>
      Response.json(
        { error: error ?? "unauthorized" },
        { status, headers: { ...noStore, "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl.href}", scope="${resource.scope}"${error ? `, error="${error}"` : ""}` } }
      );
    const bridge: RemoteAuthorization = {
      resource: resource.url,
      metadata: (path, method) => {
        if (path !== metadataUrl.pathname && !(resource.url.href === this.env.MCP_PUBLIC_URL && path === "/.well-known/oauth-protected-resource")) return undefined;
        const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS", "Content-Type": "application/json" };
        if (method === "OPTIONS") return new Response(null, { status: 204, headers });
        if (!["GET", "HEAD"].includes(method)) return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD, OPTIONS" } });
        return new Response(
          method === "HEAD" ? null : JSON.stringify({ resource: resource.url.href, authorization_servers: [this.issuer], scopes_supported: [resource.scope], bearer_methods_supported: ["header"] }),
          { headers }
        );
      },
      authenticate: async (authorization): Promise<AuthResult> => {
        const match = /^Bearer ([^\s,]+)$/i.exec(authorization ?? "");
        if (!match) return { response: challenge(401) };
        let verified;
        try {
          verified = await this.server.validateToken<{ userId: string; resource: string; accessToken?: string; organizationMember?: boolean }>(resource.url.href, match[1], this.env);
        } catch {
          return { response: Response.json({ error: "temporarily_unavailable" }, { status: 503, headers: noStore }) };
        }
        if (
          !verified ||
          verified.audience !== resource.url.href ||
          verified.expiresAt <= Date.now() / 1000 ||
          verified.props.resource !== resource.url.href ||
          verified.props.organizationMember !== true ||
          (resource.upstreamScope && !verified.props.accessToken)
        )
          return { response: challenge(401, "invalid_token") };
        if (!verified.scope.includes(resource.scope)) return { response: challenge(403, "insufficient_scope") };
        const objectId = decodeURIComponent(verified.userId).slice(this.tenant.length + 1);
        const authInfo: AuthInfo = {
          token: match[1],
          clientId: verified.clientId,
          scopes: verified.scope,
          expiresAt: verified.expiresAt,
          extra: { subject: verified.userId, objectId, organizationMember: true },
        };
        if (resource.upstreamScope && verified.props.accessToken) contexts.set(authInfo, verified.props.accessToken);
        return { authInfo };
      },
      getDownstreamToken: async (authInfo) => {
        const token = authInfo && contexts.get(authInfo);
        if (!token || !authInfo?.expiresAt || authInfo.expiresAt <= Date.now() / 1000) throw new Error("A valid Microsoft sign-in is required.");
        return token;
      },
    };
    this.bridges.set(url, bridge);
    return bridge;
  }
}
