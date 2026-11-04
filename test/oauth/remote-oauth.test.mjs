import assert from "node:assert/strict";
import { test, after } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { RemoteOAuth } from "../../dist/shared/remote-oauth.js";
import worker from "../../dist/worker.js";
import { installNetworkMock } from "./mock-network.mjs";

const tenantId = "11111111-1111-4111-8111-111111111111";
const clientId = "22222222-2222-4222-8222-222222222222";
const callerId = "33333333-3333-4333-8333-333333333333";
const options = { tenantId, clientId, clientSecret: "synthetic-secret", resourceUrl: "https://devops.example.com/mcp" };
const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
const keys = await generateKeyPair("RS256");
const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "test-key", alg: "RS256", use: "sig" }] };
const keySet = createLocalJWKSet(jwks);

async function sign(overrides = {}, privateKey = keys.privateKey) {
  return new SignJWT({
    iss: issuer,
    aud: clientId,
    ver: "2.0",
    tid: tenantId,
    oid: "user-a",
    sub: "subject-a",
    azp: callerId,
    scp: "access_as_user",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
    ...overrides,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .sign(privateKey);
}

test("rejects incomplete or unsafe OAuth configuration", () => {
  for (const invalid of [
    {},
    { ...options, tenantId: "common" },
    { ...options, clientSecret: " " },
    { ...options, resourceUrl: "http://devops.example.com/mcp" },
    { ...options, resourceUrl: "https://name:secret@example.com/mcp" },
    { ...options, resourceUrl: "https://example.com/mcp?pat=secret" },
    { ...options, scope: "read write" },
  ])
    assert.throws(() => new RemoteOAuth(invalid));
  assert.doesNotThrow(() => new RemoteOAuth({ ...options, resourceUrl: "http://127.0.0.1:3000/mcp" }));
});

test("publishes path-aware and root discovery without authenticating", async () => {
  const oauth = new RemoteOAuth(options, { keySet });
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const response = oauth.metadata(path, "GET");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      resource: options.resourceUrl,
      authorization_servers: [issuer],
      scopes_supported: [`${options.resourceUrl}/access_as_user`],
      bearer_methods_supported: ["header"],
    });
    assert.equal(oauth.metadata(path, "POST").status, 405);
    assert.equal(oauth.metadata(path, "OPTIONS").status, 204);
  }
  assert.equal(oauth.metadata("/unrelated", "GET"), undefined);
});

test("missing, malformed, PAT, and Basic credentials trigger a discovery challenge", async () => {
  const oauth = new RemoteOAuth(options, { keySet });
  for (const header of [undefined, "Basic cGF0", "Bearer pat", "Bearer token extra", "Bearer a,b"]) {
    const { response } = await oauth.authenticate(header);
    assert.equal(response.status, 401);
    assert.match(response.headers.get("www-authenticate"), /resource_metadata="https:\/\/devops.example.com\/\.well-known\/oauth-protected-resource\/mcp"/);
  }
});

test("accepts a correctly signed delegated MCP token", async () => {
  const oauth = new RemoteOAuth(options, { keySet });
  const { authInfo } = await oauth.authenticate(`Bearer ${await sign()}`);
  assert.equal(authInfo.clientId, callerId);
  assert.deepEqual(authInfo.extra, { tenantId, subject: "user-a" });
});

test("direct Entra mode applies the same employee policy to Azure DevOps and Graph", async () => {
  for (const downstream of ["azure-devops", "graph"]) {
    const oauth = new RemoteOAuth({ ...options, downstream }, { keySet });
    for (const override of [{ idp: "live.com" }, { idp: "https://sts.windows.net/44444444-4444-4444-8444-444444444444/" }, { acct: 1 }, { acct: "1" }, { idp: null }]) {
      const response = (await oauth.authenticate(`Bearer ${await sign({ email: "employee@teamflect.com", preferred_username: "employee@teamflect.com", ...override })}`)).response;
      assert.equal(response.status, 403);
      assert.match(response.headers.get("www-authenticate"), /access_denied/);
    }
    for (const claims of [{}, { idp: issuer }, { idp: `https://sts.windows.net/${tenantId}/`, acct: 0 }]) assert.ok((await oauth.authenticate(`Bearer ${await sign(claims)}`)).authInfo);
  }
});

for (const [name, claims] of [
  ["wrong audience (including Azure DevOps tokens)", { aud: "499b84ac-1321-427f-aa17-267ca6975798" }],
  ["wrong issuer", { iss: "https://attacker.example.com" }],
  ["wrong tenant", { tid: callerId }],
  ["expired token", { exp: 1 }],
  ["future token", { nbf: Math.floor(Date.now() / 1000) + 3600 }],
  ["missing expiry", { exp: undefined }],
  ["missing user identity", { oid: undefined }],
  ["v1 token", { ver: "1.0" }],
]) {
  test(`rejects ${name}`, async () => {
    const oauth = new RemoteOAuth(options, { keySet });
    const { response } = await oauth.authenticate(`Bearer ${await sign(claims)}`);
    assert.equal(response.status, 401);
  });
}

test("rejects tokens signed by another key", async () => {
  const other = await generateKeyPair("RS256");
  const oauth = new RemoteOAuth(options, { keySet });
  const { response } = await oauth.authenticate(`Bearer ${await sign({}, other.privateKey)}`);
  assert.equal(response.status, 401);
});

test("rejects missing delegated scope and app-only tokens", async () => {
  const oauth = new RemoteOAuth(options, { keySet });
  for (const scp of [undefined, "other_scope", "access_as_user_extra"]) {
    const { response } = await oauth.authenticate(`Bearer ${await sign({ scp, roles: ["access_as_user"] })}`);
    assert.equal(response.status, 403);
    assert.match(response.headers.get("www-authenticate"), /insufficient_scope/);
  }
});

test("exchanges separate per-user tokens and shares only within the verified request", async () => {
  const assertions = [];
  const oauth = new RemoteOAuth(options, {
    keySet,
    fetch: async function (url, init) {
      assert.equal(this, undefined, "Workers fetch must be called without a class receiver");
      assert.equal(init.redirect, "manual");
      assert.equal(url, `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`);
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("requested_token_use"), "on_behalf_of");
      assert.equal(body.get("scope"), "499b84ac-1321-427f-aa17-267ca6975798/.default");
      assertions.push(body.get("assertion"));
      return Response.json({ access_token: `ado-token-${assertions.length}` });
    },
  });
  const a = await oauth.authenticate(`Bearer ${await sign()}`);
  const b = await oauth.authenticate(`Bearer ${await sign({ oid: "user-b", sub: "subject-b" })}`);
  assert.deepEqual(await Promise.all([oauth.getAzureDevOpsToken(a.authInfo), oauth.getAzureDevOpsToken(a.authInfo), oauth.getAzureDevOpsToken(b.authInfo)]), [
    "ado-token-1",
    "ado-token-1",
    "ado-token-2",
  ]);
  assert.equal(assertions.length, 2);
  await assert.rejects(oauth.getAzureDevOpsToken(), /sign-in/);
  await assert.rejects(oauth.getAzureDevOpsToken({ ...a.authInfo }), /sign-in/);
  a.authInfo.expiresAt = 1;
  await assert.rejects(oauth.getAzureDevOpsToken(a.authInfo), /sign-in/);
});

test("token exchange failures never reveal upstream secrets or return the MCP token", async () => {
  const oauth = new RemoteOAuth(options, { keySet, fetch: async () => Response.json({ error_description: "secret-from-upstream" }, { status: 400 }) });
  const { authInfo } = await oauth.authenticate(`Bearer ${await sign()}`);
  await assert.rejects(oauth.getAzureDevOpsToken(authInfo), (error) => {
    assert.match(error.message, /consent/);
    assert.doesNotMatch(error.message, /secret-from-upstream/);
    return true;
  });
});

test("delegated token exchange rejects redirects without following them", async () => {
  let calls = 0;
  const oauth = new RemoteOAuth(options, {
    keySet,
    fetch: async (_url, init) => {
      calls++;
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 302, headers: { Location: "https://attacker.example/token" } });
    },
  });
  const { authInfo } = await oauth.authenticate(`Bearer ${await sign()}`);
  await assert.rejects(oauth.getDownstreamToken(authInfo), /unexpected token endpoint redirect/);
  assert.equal(calls, 1);
});

const restoreNetwork = installNetworkMock(jwks);
after(restoreNetwork);
const env = {
  ADO_ORG: "synthetic-org",
  ADO_AUTH_TYPE: "oauth",
  ADO_TENANT_ID: tenantId,
  ADO_CLIENT_ID: clientId,
  ADO_CLIENT_SECRET: options.clientSecret,
  MCP_PUBLIC_URL: options.resourceUrl,
  ADO_PAT: "must-not-be-used",
};

function rpcRequest(url, token, method = "tools/list", params = {}) {
  return new Request(url, {
    method: "POST",
    headers: {
      "accept": "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-11-25",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
}

async function assertAuthenticatedCalls(call, url) {
  const tokenA = await sign();
  const tokenB = await sign({ oid: "user-b", sub: "subject-b" });
  const initialized = await call(rpcRequest(url, tokenA, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "oauth-test", version: "1" } }));
  assert.equal(initialized.status, 200);
  assert.ok((await initialized.json()).result.serverInfo);
  assert.equal(initialized.headers.get("mcp-session-id"), null);
  const list = await call(rpcRequest(url, tokenA));
  assert.ok((await list.json()).result.tools.some((tool) => tool.name === "wit_list_backlogs"));
  const results = await Promise.all(
    [tokenA, tokenB, tokenA].map(async (token) => {
      const response = await call(rpcRequest(url, token, "tools/call", { name: "wit_list_backlogs", arguments: { team: "test" } }));
      assert.equal(response.status, 200);
      const { result } = await response.json();
      assert.ok(!result.isError, JSON.stringify(result));
      return JSON.parse(result.content[0].text).downstreamAuthorization;
    })
  );
  assert.deepEqual(results, ["Bearer ado-user-a", "Bearer ado-user-b", "Bearer ado-user-a"]);
  const get = await call(new Request(url, { headers: { authorization: `Bearer ${tokenA}` } }));
  assert.equal(get.status, 405);
}

test("Worker: discovery, PAT bypass rejection, and concurrent per-user tool execution", async () => {
  const discovery = await worker.fetch(new Request("https://devops.example.com/.well-known/oauth-protected-resource/mcp"), env);
  assert.equal(discovery.status, 200);
  for (const url of [options.resourceUrl, `${options.resourceUrl}?pat=must-not-be-used`, `${options.resourceUrl}?ado_pat=must-not-be-used`]) {
    const response = await worker.fetch(rpcRequest(url), env);
    assert.equal(response.status, 401);
  }
  await assertAuthenticatedCalls((request) => worker.fetch(request, env), options.resourceUrl);
});

test("Node HTTP: discovery and concurrent per-user tool execution", { timeout: 15000 }, async (t) => {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  const url = `http://127.0.0.1:${port}/mcp`;
  const child = spawn(
    process.execPath,
    [
      "--import",
      fileURLToPath(new URL("./mock-network.mjs", import.meta.url)),
      "dist/index.js",
      "synthetic-org",
      "--transport",
      "http",
      "--authentication",
      "oauth",
      "--http-host",
      "127.0.0.1",
      "--http-port",
      String(port),
    ],
    { env: { ...process.env, ...env, MCP_PUBLIC_URL: url, OAUTH_TEST_JWKS: JSON.stringify(jwks) }, stdio: ["ignore", "ignore", "pipe"] }
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
  });
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(new URL("/.well-known/oauth-protected-resource/mcp", url));
      assert.equal(response.status, 200);
      assert.equal((await response.json()).resource, url);
      ready = true;
      break;
    } catch {
      if (child.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }
  assert.ok(ready, stderr);
  const unauthorized = await fetch(rpcRequest(`${url}?pat=must-not-be-used`));
  assert.equal(unauthorized.status, 401);
  await assertAuthenticatedCalls((request) => fetch(request), url);
});
