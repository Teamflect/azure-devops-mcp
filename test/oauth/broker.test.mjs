import assert from "node:assert/strict";
import { test, after } from "node:test";
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from "jose";
import { discoverAuthorizationServerMetadata, startAuthorization, exchangeAuthorization, refreshAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthBroker } from "../../dist/shared/oauth-broker.js";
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
const keys = await generateKeyPair("RS256");
const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "broker", alg: "RS256" }] };
const keySet = createLocalJWKSet(jwks);
const ctx = { waitUntil: (promise) => promise.catch(() => {}), passThroughOnException() {}, props: {} };
const nonces = new Map();
const microsoftCalls = [];
let failure;
let identityOverride = {};
const microsoft = async (url, init) => {
  const params = new URLSearchParams(init.body);
  microsoftCalls.push({ url, params, init });
  assert.equal(url, `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`);
  assert.equal(params.get("client_id"), client);
  assert.equal(params.get("client_secret"), "one-entra-secret");
  assert.equal(params.has("resource"), false);
  assert.equal(init.redirect, "error");
  if (failure) return Response.json({ error: failure, error_description: "private-Microsoft-diagnostics" }, { status: 400 });
  const code = params.get("code");
  const user = code ?? params.get("refresh_token").split("/")[1];
  const payload = { access_token: `upstream-access/${user}/${microsoftCalls.length}`, token_type: "Bearer", refresh_token: `upstream-refresh/${user}/${microsoftCalls.length}`, expires_in: 3600 };
  if (code) {
    assert.equal(params.get("redirect_uri"), `${issuer}/oauth/callback`);
    assert.ok(params.get("code_verifier"));
    payload.id_token = await new SignJWT({ tid: tenant, oid: user, nonce: nonces.get(code), ...identityOverride })
      .setProtectedHeader({ alg: "RS256", kid: "broker" })
      .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`)
      .setAudience(client)
      .setSubject(user)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(keys.privateKey);
  }
  return Response.json(payload);
};
function fixture() {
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
  };
  const broker = new OAuthBroker(env, { keySet, fetch: microsoft });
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
  assert.equal((await finish(f, flow, { cookie: false })).status, 400);
  assert.equal((await finish(f, flow, { state: "wrong-state" })).status, 400);
  assert.equal((await finish(f, flow)).status, 302);
  assert.equal((await finish(f, flow)).status, 400);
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
      assert.notEqual((await finish(f, flow)).status, 302);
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
