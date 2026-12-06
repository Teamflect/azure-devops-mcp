import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from "jose";
import { discoverAuthorizationServerMetadata, startAuthorization, exchangeAuthorization, refreshAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthBroker } from "../../dist/shared/oauth-broker.js";
import { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import worker from "../../dist/worker.js";

class MemoryKV {
  records = new Map();
  async get(key, options) {
    const record = this.records.get(key);
    if (!record || (record.expires && record.expires <= Date.now() / 1000)) return null;
    return options === "json" || options?.type === "json" ? JSON.parse(record.value) : record.value;
  }
  async put(key, value, options = {}) {
    this.records.set(key, { value, expires: options.expiration ?? (options.expirationTtl ? Date.now() / 1000 + options.expirationTtl : undefined) });
  }
  async delete(key) {
    this.records.delete(key);
  }
  async list({ prefix = "" } = {}) {
    return { keys: [...this.records.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cacheStatus: null };
  }
}
const tenant = "11111111-1111-4111-8111-111111111111";
const client = "22222222-2222-4222-8222-222222222222";
const issuer = "https://mcp.example.com";
const todo = `${issuer}/todo/mcp`;
const devops = `${issuer}/mcp`;
const canny = `${issuer}/canny/mcp`;
const cannyUser = "33333333-3333-4333-8333-333333333333";
const keys = await generateKeyPair("RS256");
const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "broker", alg: "RS256" }] };
const keySet = createLocalJWKSet(jwks);
const ctx = { waitUntil: (promise) => promise.catch(() => undefined), passThroughOnException: () => undefined, props: {} };
const nonces = new Map();
const microsoftCalls = [];
let failure;
let failureCodes = [];
let identityOverride = {};
const microsoft = async function (url, init) {
  assert.equal(this, undefined, "Workers fetch must be called without a class receiver");
  const params = new URLSearchParams(init.body);
  microsoftCalls.push({ url, params, init });
  assert.equal(url, `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`);
  assert.equal(params.get("client_id"), client);
  assert.equal(params.get("client_secret"), "one-entra-secret");
  assert.equal(params.has("resource"), false);
  assert.equal(init.redirect, "manual");
  if (failure) return Response.json({ error: failure, error_codes: failureCodes, error_description: "private-Microsoft-diagnostics" }, { status: 400 });
  const code = params.get("code");
  const user = code ?? params.get("refresh_token").split("/")[1];
  const payload = { access_token: `upstream-access/${user}/${microsoftCalls.length}`, token_type: "Bearer", refresh_token: `upstream-refresh/${user}/${microsoftCalls.length}`, expires_in: 3600 };
  const identityOnly = params.get("scope") === "openid profile offline_access";
  if (code || params.get("scope").split(" ").includes("openid")) {
    if (code) {
      assert.equal(params.get("redirect_uri"), `${issuer}/oauth/callback`);
      assert.ok(params.get("code_verifier"));
    }
    payload.id_token = await new SignJWT({ tid: tenant, oid: user, nonce: nonces.get(code), ...identityOverride })
      .setProtectedHeader({ alg: "RS256", kid: "broker" })
      .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`)
      .setAudience(client)
      .setSubject(user)
      .setIssuedAt()
      .setExpirationTime(identityOnly ? "1h" : "5m")
      .sign(keys.privateKey);
  }
  if (identityOnly) {
    delete payload.access_token;
    delete payload.token_type;
    delete payload.expires_in;
  }
  return Response.json(payload);
};
function fixture(dependencies = {}, extraEnv = {}) {
  const env = {
    ADO_ORG: "synthetic-org",
    ADO_AUTH_TYPE: "oauth",
    ADO_TENANT_ID: tenant,
    ADO_CLIENT_ID: client,
    ADO_CLIENT_SECRET: "one-entra-secret",
    MCP_PUBLIC_URL: devops,
    MCP_OAUTH_SCOPE: "devops.access",
    TODO_MCP_PUBLIC_URL: todo,
    TODO_MCP_OAUTH_SCOPE: "todo.access",
    MCP_OAUTH_ISSUER: issuer,
    OAUTH_KV: new MemoryKV(),
    ...extraEnv,
  };
  const broker = new OAuthBroker(env, { keySet, fetch: microsoft, ...dependencies });
  const fetchFn = (url, init) => broker.handle(new Request(url, init), ctx);
  return { env, broker, fetchFn };
}
function cookies(response, jar) {
  for (const value of response.headers.getSetCookie()) {
    const [pair] = value.split(";");
    const separator = pair.indexOf("=");
    if (/max-age=0/i.test(value)) jar.delete(pair.slice(0, separator));
    else jar.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
}
const cookieHeader = (jar) => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
async function registered(f, callback = "http://127.0.0.1:9876/callback") {
  const response = await f.fetchFn(`${issuer}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test client <script>bad()</script>",
      redirect_uris: [callback],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}
async function begin(f, { resource = todo, scope = "todo.access", clientInfo, jar = new Map(), user = "user-a" } = {}) {
  clientInfo ??= await registered(f);
  const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn: f.fetchFn });
  const authorization = await startAuthorization(issuer, {
    metadata,
    clientInformation: clientInfo,
    redirectUrl: new URL(clientInfo.redirect_uris[0]),
    scope: `${scope} offline_access`,
    state: "original-client-state",
    resource: new URL(resource),
  });
  const response = await f.fetchFn(authorization.authorizationUrl, { headers: { Cookie: cookieHeader(jar) } });
  assert.equal(response.status, 200, await response.clone().text());
  const html = await response.text();
  assert.ok(html.includes("Continue with Microsoft"));
  assert.ok(!html.includes("<script>bad()</script>"));
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  cookies(response, jar);
  const handle = html.match(/name="handle" value="([^"]+)"/)[1];
  return { ...authorization, clientInfo, metadata, jar, handle, user, resource };
}
async function approve(f, flow, { cookie = true, decision = "approve" } = {}) {
  const response = await f.fetchFn(`${issuer}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: cookieHeader(flow.jar) } : {}) },
    body: new URLSearchParams({ handle: flow.handle, decision }),
  });
  if (response.status === 302 && decision === "approve") {
    cookies(response, flow.jar);
    const upstream = new URL(response.headers.get("location"));
    assert.equal(upstream.hostname, "login.microsoftonline.com");
    assert.equal(upstream.searchParams.get("client_id"), client);
    assert.equal(upstream.searchParams.get("redirect_uri"), `${issuer}/oauth/callback`);
    assert.equal(upstream.searchParams.get("code_challenge_method"), "S256");
    assert.notEqual(upstream.searchParams.get("state"), "original-client-state");
    nonces.set(flow.user, upstream.searchParams.get("nonce"));
    flow.upstream = upstream;
  }
  return response;
}
async function finish(f, flow, { cookie = true, code = flow.user, state = flow.upstream.searchParams.get("state") } = {}) {
  return f.fetchFn(`${issuer}/oauth/callback?${new URLSearchParams({ code, state })}`, { headers: cookie ? { Cookie: cookieHeader(flow.jar) } : {} });
}
async function connect(f, options) {
  const flow = await begin(f, options);
  assert.equal((await approve(f, flow)).status, 302);
  const response = await finish(f, flow);
  assert.equal(response.status, 302, await response.clone().text());
  const callback = new URL(response.headers.get("location"));
  assert.equal(callback.searchParams.get("state"), "original-client-state");
  assert.equal(callback.searchParams.get("iss"), issuer);
  const tokens = await exchangeAuthorization(issuer, {
    metadata: flow.metadata,
    clientInformation: flow.clientInfo,
    authorizationCode: callback.searchParams.get("code"),
    codeVerifier: flow.codeVerifier,
    redirectUri: flow.clientInfo.redirect_uris[0],
    resource: new URL(flow.resource),
    fetchFn: f.fetchFn,
  });
  return { ...flow, tokens, callback };
}

test("one Entra app handles automatically registered local and web MCP clients, scopes and encrypted storage", async () => {
  const f = fixture();
  const local = await connect(f);
  const web = await connect(f, { clientInfo: await registered(f, "https://chatgpt.com/connector_platform_oauth_redirect"), resource: devops, scope: "devops.access", user: "user-b" });
  assert.notEqual(local.clientInfo.client_id, web.clientInfo.client_id);
  assert.notEqual(local.clientInfo.client_id, client);
  assert.ok(local.tokens.refresh_token);
  assert.ok(!local.tokens.access_token.includes("upstream-access"));
  for (const [flow, expected] of [
    [local, "user-a"],
    [web, "user-b"],
  ]) {
    const bridge = f.broker.getResource(flow.resource);
    const auth = await bridge.authenticate(`Bearer ${flow.tokens.access_token}`);
    assert.ok(auth.authInfo);
    assert.match(await bridge.getDownstreamToken(auth.authInfo), new RegExp(`upstream-access/${expected}/`));
    await assert.rejects(bridge.getDownstreamToken({ ...auth.authInfo }), /sign-in/);
  }
  const rawKV = JSON.stringify([...f.env.OAUTH_KV.records.values()]);
  for (const value of ["upstream-access/", "upstream-refresh/", "one-entra-secret"]) assert.ok(!rawKV.includes(value), value);
  assert.equal(local.tokens.id_token, undefined);
  assert.ok(microsoftCalls.some(({ params }) => params.get("scope").includes("Tasks.ReadWrite")));
  assert.ok(microsoftCalls.some(({ params }) => params.get("scope").includes("499b84ac-1321-427f-aa17-267ca6975798/.default")));
});

test("encrypted grants survive broker instances; refresh rotates saved Microsoft tokens and MCP tokens", async () => {
  const f = fixture();
  const flow = await connect(f);
  const restarted = new OAuthBroker(f.env, { keySet, fetch: microsoft });
  assert.ok((await restarted.getResource(todo).authenticate(`Bearer ${flow.tokens.access_token}`)).authInfo);
  const tokens = await refreshAuthorization(issuer, {
    metadata: flow.metadata,
    clientInformation: flow.clientInfo,
    refreshToken: flow.tokens.refresh_token,
    resource: new URL(todo),
    fetchFn: (url, init) => restarted.handle(new Request(url, init), ctx),
  });
  assert.notEqual(tokens.access_token, flow.tokens.access_token);
  assert.notEqual(tokens.refresh_token, flow.tokens.refresh_token);
  assert.equal(microsoftCalls.at(-1).params.get("grant_type"), "refresh_token");
  assert.match(microsoftCalls.at(-1).params.get("refresh_token"), /^upstream-refresh\/user-a\//);
  assert.ok((await restarted.getResource(todo).authenticate(`Bearer ${tokens.access_token}`)).authInfo);
});

test("browser-bound consent and upstream state reject missing cookies, tampering, replay and denial", async () => {
  const f = fixture();
  const flow = await begin(f);
  assert.equal((await approve(f, flow, { cookie: false })).status, 400);
  assert.equal((await approve(f, flow)).status, 302);
  const missingCookie = await finish(f, flow, { cookie: false });
  assert.equal(missingCookie.status, 400);
  assert.match(await missingCookie.text(), /Reference: browser_cookie_missing/);
  assert.equal((await finish(f, flow, { state: "wrong-state" })).status, 400);
  assert.equal((await finish(f, flow)).status, 302);
  const replay = await finish(f, flow);
  assert.equal(replay.status, 400);
  assert.match(await replay.text(), /Reference: state_expired_or_used/);
  const denied = await begin(f);
  const response = await approve(f, denied, { decision: "deny" });
  assert.equal(response.status, 302);
  assert.equal(new URL(response.headers.get("location")).searchParams.get("error"), "access_denied");
});

test("Microsoft identity nonce/tenant validation and upstream errors cannot finish a connection", async () => {
  for (const override of [{ nonce: "wrong-nonce" }, { tid: "other-tenant" }]) {
    const f = fixture();
    const flow = await begin(f);
    await approve(f, flow);
    identityOverride = override;
    try {
      const response = await finish(f, flow);
      assert.equal(response.status, 400);
      assert.match(await response.text(), /Reference: microsoft_identity/);
    } finally {
      identityOverride = {};
    }
    assert.ok(![...f.env.OAUTH_KV.records.keys()].some((key) => key.startsWith("grant:")));
  }
  const f = fixture();
  const flow = await connect(f);
  failure = "invalid_grant";
  try {
    const response = await f.fetchFn(`${issuer}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: flow.clientInfo.client_id, grant_type: "refresh_token", refresh_token: flow.tokens.refresh_token, resource: todo }),
    });
    assert.equal(response.status, 400);
    assert.ok(!(await response.text()).includes("private-Microsoft-diagnostics"));
  } finally {
    failure = undefined;
  }
  assert.equal((await f.broker.getResource(todo).authenticate(`Bearer ${flow.tokens.access_token}`)).response.status, 401);
});

test("callback identifies Microsoft rejection with a numeric AADSTS code and exposes no upstream details", async () => {
  const f = fixture();
  const flow = await begin(f);
  await approve(f, flow);
  failure = "invalid_client";
  failureCodes = ["private-code-must-not-escape", 7000215];
  const originalWarn = console.warn;
  const diagnostics = [];
  console.warn = (line) => diagnostics.push(line);
  try {
    const response = await finish(f, flow);
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.text();
    assert.match(body, /Reference: microsoft_token_AADSTS7000215/);
    for (const secret of ["private-Microsoft-diagnostics", "private-code-must-not-escape", "one-entra-secret", flow.user]) {
      assert.ok(!body.includes(secret));
      assert.ok(!diagnostics.join(" ").includes(secret));
    }
    assert.deepEqual(diagnostics.map(JSON.parse), [{ event: "oauth_callback_failed", reference: "microsoft_token_AADSTS7000215" }]);
  } finally {
    failure = undefined;
    failureCodes = [];
    console.warn = originalWarn;
  }
});

test("resource separation, PKCE and redirects are enforced by the real OAuth provider", async () => {
  const f = fixture();
  const flow = await connect(f);
  assert.equal((await f.broker.getResource(devops).authenticate(`Bearer ${flow.tokens.access_token}`)).response.status, 401);
  const mismatch = new URL(flow.authorizationUrl);
  mismatch.searchParams.set("redirect_uri", "https://evil.example/callback");
  const response = await f.fetchFn(mismatch);
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("location"), null);
  const plain = new URL(flow.authorizationUrl);
  plain.searchParams.set("code_challenge_method", "plain");
  assert.notEqual((await f.fetchFn(plain)).status, 200);
  const wrongResource = new URL(flow.authorizationUrl);
  wrongResource.searchParams.set("resource", "https://graph.microsoft.com");
  assert.notEqual((await f.fetchFn(wrongResource)).status, 200);
  const wrongScope = new URL(flow.authorizationUrl);
  wrongScope.searchParams.set("scope", "devops.access");
  assert.equal(new URL((await f.fetchFn(wrongScope)).headers.get("location")).searchParams.get("error"), "invalid_scope");
});

test("Microsoft token redirects are rejected without forwarding credentials or redirecting the browser", async () => {
  let calls = 0;
  const f = fixture({
    fetch: async (url, init) => {
      calls++;
      assert.equal(url, `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`);
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 302, headers: { Location: "https://attacker.example/token" } });
    },
  });
  const flow = await begin(f);
  await approve(f, flow);
  const response = await finish(f, flow);
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("location"), null);
  const body = await response.text();
  assert.match(body, /Reference: microsoft_token_redirect/);
  assert.ok(!body.includes("attacker.example"));
  assert.equal(calls, 1);
});

test("Worker serves both catalogs using broker tokens and forwards each user's saved token only to Graph", async () => {
  const f = fixture();
  const a = await connect(f);
  const b = await connect(f, { user: "user-b" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => Response.json({ value: [{ id: "list", displayName: new Headers(init.headers).get("authorization") }] });
  try {
    for (const flow of [a, b]) {
      const response = await worker.fetch(
        new Request(todo, {
          method: "POST",
          headers: { "Authorization": `Bearer ${flow.tokens.access_token}`, "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "todo_list_lists", arguments: {} } }),
        }),
        f.env,
        ctx
      );
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.ok(JSON.stringify(payload).includes(`upstream-access/${flow.user}/`), JSON.stringify(payload));
    }
    for (const resource of [devops, todo]) {
      const path = `/.well-known/oauth-protected-resource${new URL(resource).pathname}`;
      const response = await worker.fetch(new Request(`${issuer}${path}`), f.env, ctx);
      assert.deepEqual((await response.json()).authorization_servers, [issuer]);
    }
    const unauthorized = await worker.fetch(new Request(devops), f.env, ctx);
    assert.equal(unauthorized.status, 401);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Canny uses identity-only OAuth, encrypted refresh and a distinct resource with no Microsoft API token", async () => {
  const f = fixture({}, { CANNY_MCP_PUBLIC_URL: canny, CANNY_MCP_OAUTH_SCOPE: "canny.access" });
  const flow = await connect(f, { resource: canny, scope: "canny.access", user: cannyUser });
  assert.equal(flow.upstream.searchParams.get("scope"), "openid profile offline_access");
  const bridge = f.broker.getResource(canny);
  const authenticated = await bridge.authenticate(`Bearer ${flow.tokens.access_token}`);
  assert.equal(authenticated.authInfo.extra.objectId, cannyUser);
  assert.equal(authenticated.authInfo.extra.organizationMember, true);
  await assert.rejects(bridge.getDownstreamToken(authenticated.authInfo), /sign-in/);
  for (const resource of [devops, todo]) assert.equal((await f.broker.getResource(resource).authenticate(`Bearer ${flow.tokens.access_token}`)).response.status, 401);
  const todoFlow = await connect(f);
  assert.equal((await bridge.authenticate(`Bearer ${todoFlow.tokens.access_token}`)).response.status, 401);
  const restarted = new OAuthBroker(f.env, { keySet, fetch: microsoft });
  const refreshed = await refreshAuthorization(issuer, {
    metadata: flow.metadata,
    clientInformation: flow.clientInfo,
    refreshToken: flow.tokens.refresh_token,
    resource: new URL(canny),
    fetchFn: (url, init) => restarted.handle(new Request(url, init), ctx),
  });
  assert.notEqual(refreshed.access_token, flow.tokens.access_token);
  assert.notEqual(refreshed.refresh_token, flow.tokens.refresh_token);
  assert.equal(microsoftCalls.at(-1).params.get("scope"), "openid profile offline_access");
  assert.equal((await restarted.getResource(canny).authenticate(`Bearer ${refreshed.access_token}`)).authInfo.extra.organizationMember, true);
  const stored = JSON.stringify([...f.env.OAUTH_KV.records.values()]);
  assert.ok(!stored.includes("upstream-refresh/"));
});

test("all three endpoints pin Microsoft sign-in to the configured tenant and reject cross-tenant identities", async () => {
  for (const [resource, scope] of [
    [devops, "devops.access"],
    [todo, "todo.access"],
    [canny, "canny.access"],
  ]) {
    const f = fixture({}, { CANNY_MCP_PUBLIC_URL: canny });
    const flow = await begin(f, { resource, scope });
    await approve(f, flow);
    assert.equal(flow.upstream.origin, "https://login.microsoftonline.com");
    assert.equal(flow.upstream.pathname, `/${tenant}/oauth2/v2.0/authorize`);
    identityOverride = { tid: "44444444-4444-4444-8444-444444444444" };
    try {
      const response = await finish(f, flow);
      assert.equal(response.status, 400);
      assert.match(await response.text(), /Reference: microsoft_identity/);
      assert.ok(![...f.env.OAUTH_KV.records.keys()].some((key) => key.startsWith("grant:")));
    } finally {
      identityOverride = {};
    }
  }
});

test("all three endpoints recheck the tenant and employee identity on refresh", async () => {
  for (const [resource, scope] of [
    [devops, "devops.access"],
    [todo, "todo.access"],
    [canny, "canny.access"],
  ]) {
    for (const override of [{ tid: "44444444-4444-4444-8444-444444444444" }, { idp: "live.com" }, { acct: 1 }]) {
      const f = fixture({}, { CANNY_MCP_PUBLIC_URL: canny });
      const flow = await connect(f, { resource, scope });
      identityOverride = override;
      try {
        await assert.rejects(
          refreshAuthorization(issuer, { metadata: flow.metadata, clientInformation: flow.clientInfo, refreshToken: flow.tokens.refresh_token, resource: new URL(resource), fetchFn: f.fetchFn })
        );
        assert.ok(microsoftCalls.at(-1).params.get("scope").split(" ").includes("openid"));
        assert.equal((await f.broker.getResource(resource).authenticate(`Bearer ${flow.tokens.access_token}`)).response.status, 401);
      } finally {
        identityOverride = {};
      }
    }
  }
});

test("legacy tokens without employee verification trigger refresh and migrate without losing the connection", async () => {
  for (const [resource, scope] of [
    [devops, "devops.access"],
    [todo, "todo.access"],
    [canny, "canny.access"],
  ]) {
    const f = fixture({}, { CANNY_MCP_PUBLIC_URL: canny });
    const flow = await begin(f, { resource, scope });
    const userId = encodeURIComponent(`${tenant}:user-a`);
    // Public provider APIs model grants issued by the previous deployed version.
    const legacy = new OAuthAuthorizationServer({
      issuer,
      resources: [devops, todo, canny],
      scopesSupported: ["devops.access", "todo.access", "canny.access", "offline_access"],
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      tokenExchangeCallback: ({ props }) => ({ newProps: props, accessTokenProps: { userId: props.userId, resource: props.resource, accessToken: props.accessToken } }),
    });
    const helpers = legacy.getOAuthApi(f.env);
    const parsed = await helpers.parseAuthRequest(new Request(flow.authorizationUrl));
    const { redirectTo } = await helpers.completeAuthorization({
      request: parsed,
      userId,
      metadata: {},
      scope: parsed.scope,
      props: { userId, resource, accessToken: "legacy-microsoft-access", refreshToken: "upstream-refresh/user-a/legacy", expiresAt: Math.floor(Date.now() / 1000) + 3600 },
    });
    const tokens = await exchangeAuthorization(issuer, {
      metadata: flow.metadata,
      clientInformation: flow.clientInfo,
      authorizationCode: new URL(redirectTo).searchParams.get("code"),
      codeVerifier: flow.codeVerifier,
      redirectUri: flow.clientInfo.redirect_uris[0],
      resource: new URL(resource),
      fetchFn: (url, init) => legacy.fetch(new Request(url, init), f.env, ctx),
    });
    const bridge = f.broker.getResource(resource);
    const rejected = await bridge.authenticate(`Bearer ${tokens.access_token}`);
    assert.equal(rejected.response.status, 401);
    assert.match(rejected.response.headers.get("www-authenticate"), /invalid_token/);
    const refreshed = await refreshAuthorization(issuer, {
      metadata: flow.metadata,
      clientInformation: flow.clientInfo,
      refreshToken: tokens.refresh_token,
      resource: new URL(resource),
      fetchFn: f.fetchFn,
    });
    assert.equal((await bridge.authenticate(`Bearer ${refreshed.access_token}`)).authInfo.extra.organizationMember, true);
  }
});

test("Canny refresh rejects identity changes or a user becoming an external identity", async () => {
  for (const override of [{ oid: "44444444-4444-4444-8444-444444444444" }, { idp: "live.com" }, { acct: 1 }]) {
    const f = fixture({}, { CANNY_MCP_PUBLIC_URL: canny });
    const flow = await connect(f, { resource: canny, scope: "canny.access", user: cannyUser });
    identityOverride = override;
    try {
      await assert.rejects(
        refreshAuthorization(issuer, { metadata: flow.metadata, clientInformation: flow.clientInfo, refreshToken: flow.tokens.refresh_token, resource: new URL(canny), fetchFn: f.fetchFn })
      );
    } finally {
      identityOverride = {};
    }
  }
});

test("all three endpoints accept home-tenant work identities without email claims or user allowlists", async () => {
  for (const [resource, scope] of [
    [devops, "devops.access"],
    [todo, "todo.access"],
    [canny, "canny.access"],
  ]) {
    for (const override of [{}, { idp: `https://login.microsoftonline.com/${tenant}/v2.0` }, { idp: `https://sts.windows.net/${tenant}/`, acct: 0 }, { acct: "0" }]) {
      const f = fixture({}, { CANNY_MCP_PUBLIC_URL: canny });
      identityOverride = override;
      try {
        const flow = await connect(f, { resource, scope, user: cannyUser });
        assert.equal((await f.broker.getResource(resource).authenticate(`Bearer ${flow.tokens.access_token}`)).authInfo.extra.organizationMember, true);
      } finally {
        identityOverride = {};
      }
    }
  }
});

test("all three endpoints reject guests even with a teamflect.com email and username", async () => {
  for (const [resource, scope] of [
    [devops, "devops.access"],
    [todo, "todo.access"],
    [canny, "canny.access"],
  ]) {
    for (const override of [{ idp: "https://sts.windows.net/44444444-4444-4444-8444-444444444444/" }, { idp: "live.com" }, { acct: 1 }, { acct: "1" }, { idp: null }]) {
      const f = fixture({}, { CANNY_MCP_PUBLIC_URL: canny });
      const flow = await begin(f, { resource, scope, user: cannyUser });
      await approve(f, flow);
      identityOverride = { email: "employee@teamflect.com", preferred_username: "employee@teamflect.com", ...override };
      try {
        const response = await finish(f, flow);
        assert.equal(response.status, 302);
        assert.equal(new URL(response.headers.get("location")).searchParams.get("error"), "access_denied");
        assert.ok(![...f.env.OAUTH_KV.records.keys()].some((key) => key.startsWith("grant:")));
      } finally {
        identityOverride = {};
      }
    }
  }
});

test("Worker serves Canny to every home-tenant work account with workspace-key and resource isolation", async () => {
  const f = fixture({}, { CANNY_MCP_PUBLIC_URL: canny, CANNY_API_KEY: "canny-workspace-secret" });
  const allowed = await connect(f, { resource: canny, scope: "canny.access", user: cannyUser });
  const secondEmployee = await connect(f, { resource: canny, scope: "canny.access", user: "44444444-4444-4444-8444-444444444444" });
  const todoFlow = await connect(f);
  const call = (flow, method = "tools/list", params = {}, config = f.env) =>
    worker.fetch(
      new Request(canny, {
        method: "POST",
        headers: { "Authorization": `Bearer ${flow.tokens.access_token}`, "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      config,
      ctx
    );
  const metadata = await worker.fetch(new Request(`${issuer}/.well-known/oauth-protected-resource/canny/mcp`), f.env, ctx);
  assert.deepEqual(await metadata.json(), { resource: canny, authorization_servers: [issuer], scopes_supported: ["canny.access"], bearer_methods_supported: ["header"] });
  const challenge = await worker.fetch(new Request(`${canny}?apiKey=canny-workspace-secret`), f.env, ctx);
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get("www-authenticate"), /oauth-protected-resource\/canny\/mcp/);
  assert.equal((await call(secondEmployee)).status, 200);
  assert.equal((await call(todoFlow)).status, 401);
  const catalog = (await (await call(allowed)).json()).result.tools;
  assert.equal(catalog.length, 12);
  assert.ok(catalog.every((tool) => tool.name.startsWith("canny_")));
  assert.equal((await call(allowed, "tools/list", {}, { ...f.env, ADO_ORG: undefined })).status, 200);
  assert.equal((await (await call(allowed, "tools/list", {}, { ...f.env, CANNY_MCP_ENABLE_WRITES: "true" })).json()).result.tools.length, 18);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(url, "https://canny.io/api/v1/boards/list");
    assert.deepEqual(JSON.parse(init.body), { apiKey: "canny-workspace-secret" });
    assert.equal(new Headers(init.headers).get("authorization"), null);
    return Response.json({ boards: [{ id: "canny-board" }] });
  };
  try {
    const response = await call(allowed, "tools/call", { name: "canny_list_boards", arguments: {} });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.deepEqual(JSON.parse(payload.result.content[0].text), { boards: [{ id: "canny-board" }] });
    assert.ok(!JSON.stringify(payload).includes("canny-workspace-secret"));
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok(!JSON.stringify([...f.env.OAUTH_KV.records.values()]).includes("canny-workspace-secret"));
});

test("Knowledge metadata and Microsoft scope remain a separate Sites.Selected resource", async () => {
  const knowledge = `${issuer}/knowledge/mcp`;
  const f = fixture({}, { KNOWLEDGE_MCP_PUBLIC_URL: knowledge, KNOWLEDGE_MCP_OAUTH_SCOPE: "knowledge.access" });
  const metadata = await (await f.fetchFn(`${issuer}/.well-known/oauth-authorization-server`)).json();
  assert.ok(metadata.scopes_supported.includes("knowledge.access"));
  const flow = await begin(f, { resource: knowledge, scope: "knowledge.access", user: "knowledge-user" });
  assert.equal((await approve(f, flow)).status, 302);
  const upstream = flow.upstream;
  assert.ok(upstream.searchParams.get("scope").includes("https://teambleecom.sharepoint.com/Sites.Selected"));
  assert.ok(!upstream.searchParams.get("scope").includes("Sites.ReadWrite.All"));
  const challenge = await f.broker.getResource(knowledge).authenticate(undefined);
  assert.equal(challenge.response.status, 401);
  assert.match(challenge.response.headers.get("WWW-Authenticate"), /knowledge\/mcp/);
});

test("Marketing Insights uses identity-only OAuth and accepts only tokens for its resource", async () => {
  const resource = issuer + "/marketing/mcp";
  const f = fixture({}, { MARKETING_MCP_PUBLIC_URL: resource });
  const flow = await connect(f, { resource, scope: "marketing.access" });
  assert.equal(flow.upstream.searchParams.get("scope"), "openid profile offline_access");
  const bearer = "Bearer " + flow.tokens.access_token;
  const bridge = f.broker.getResource(resource);
  const auth = await bridge.authenticate(bearer);
  assert.equal(auth.authInfo.extra.organizationMember, true);
  await assert.rejects(bridge.getDownstreamToken(auth.authInfo), /Microsoft sign-in/);
  assert.equal((await f.broker.getResource(todo).authenticate(bearer)).response.status, 401);
  const todoFlow = await connect(f);
  assert.equal((await bridge.authenticate("Bearer " + todoFlow.tokens.access_token)).response.status, 401);
  const metadata = await worker.fetch(new Request(issuer + "/.well-known/oauth-protected-resource/marketing/mcp"), f.env, ctx);
  assert.deepEqual(await metadata.json(), { resource, authorization_servers: [issuer], scopes_supported: ["marketing.access"], bearer_methods_supported: ["header"] });
  const response = await worker.fetch(new Request(resource, { method: "POST", headers: { Authorization: bearer } }), f.env, ctx);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "marketing_insights_not_configured" });

  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const env = {
    ...f.env,
    MARKETING_INSIGHTS: {
      async getReport(...args) {
        assert.deepEqual(args, ["traffic", yesterday, yesterday]);
        return { report: "traffic", sessions: 17 };
      },
    },
  };
  const call = await worker.fetch(
    new Request(resource, {
      method: "POST",
      headers: { "Authorization": bearer, "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "marketing_get_traffic", arguments: { from: yesterday, to: yesterday } } }),
    }),
    env,
    ctx
  );
  assert.equal(call.status, 200);
  const payload = await call.json();
  assert.deepEqual(JSON.parse(payload.result.content[0].text), { report: "traffic", sessions: 17 });
});
