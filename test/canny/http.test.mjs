import assert from "node:assert/strict";
import { test } from "node:test";
import { createCannyEndpoint } from "../../dist/canny/endpoint.js";
import { createCannyHandler } from "../../dist/canny/handler.js";
import worker from "../../dist/worker.js";

const url = "https://mcp.example.com/canny/mcp";
const user = "33333333-3333-4333-8333-333333333333";
const env = { CANNY_API_KEY: "workspace-secret", CANNY_MCP_PUBLIC_URL: url, CANNY_MCP_ALLOWED_ORIGINS: "https://client.example.com" };
function request(method = "tools/list", params = {}, bearer = "valid", extraHeaders = {}) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...extraHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}
function authorization(organizationMember = true) {
  return {
    resource: new URL(url),
    metadata: () => undefined,
    authenticate: async (value) =>
      value === "Bearer valid"
        ? { authInfo: { token: "valid", clientId: "client", scopes: ["canny.access"], extra: { objectId: user, organizationMember } } }
        : { response: new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/canny/mcp"' } }) },
    getDownstreamToken: async () => {
      assert.fail("Canny must not use a Microsoft downstream token");
    },
  };
}

test("Canny is opt-in with an independent endpoint path and broker resource", () => {
  assert.equal(createCannyEndpoint({}), undefined);
  const endpoint = createCannyEndpoint(env, undefined, authorization());
  assert.ok(endpoint.matches("/canny/mcp"));
  assert.ok(endpoint.matches("/.well-known/oauth-protected-resource/canny/mcp"));
  assert.ok(!endpoint.matches("/mcp"));
  for (const path of ["/", "/mcp", "/todo/mcp", "/authorize", "/oauth/token", "/.well-known/test"])
    assert.throws(() => createCannyEndpoint({ ...env, CANNY_MCP_PUBLIC_URL: `https://mcp.example.com${path}` }), /separate endpoint/);
  assert.throws(() => createCannyEndpoint({ ...env, CANNY_MCP_PUBLIC_URL: "https://user:pass@mcp.example.com/canny/mcp" }), /HTTPS endpoint/);
  assert.throws(() => createCannyEndpoint(env, undefined, { ...authorization(), resource: new URL("https://mcp.example.com/todo/mcp") }), /must match/);
});

test("requires OAuth, verified organization membership, and a configured server API key", async () => {
  assert.equal((await createCannyHandler(env)(request())).status, 503);
  assert.equal((await createCannyHandler(env, authorization())(request("tools/list", {}, null))).status, 401);
  for (const membership of [false, null, "true", 1]) assert.equal((await createCannyHandler(env, authorization(membership))(request())).status, 403);
  assert.equal((await createCannyHandler({ ...env, CANNY_API_KEY: undefined }, authorization())(request())).status, 503);
});

test("serves stateless MCP discovery and calls Canny without forwarding the MCP bearer token", async () => {
  let calls = 0;
  const handle = createCannyHandler(env, authorization(), async (_url, init) => {
    calls++;
    assert.equal(new Headers(init.headers).get("authorization"), null);
    assert.deepEqual(JSON.parse(init.body), { apiKey: "workspace-secret" });
    return Response.json({ boards: [{ id: "board" }] });
  });
  const init = await handle(request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }));
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("mcp-session-id"), null);
  assert.equal((await init.json()).result.serverInfo.name, "Canny");
  assert.equal((await (await handle(request())).json()).result.tools.length, 12);
  const response = await handle(request("tools/call", { name: "canny_list_boards", arguments: {} }));
  const payload = await response.json();
  assert.ok(!payload.result.isError, JSON.stringify(payload));
  assert.deepEqual(JSON.parse(payload.result.content[0].text), { boards: [{ id: "board" }] });
  assert.equal(calls, 1);
  assert.equal((await handle(new Request(url, { headers: { Authorization: "Bearer valid" } }))).status, 405);
});

test("enforces browser origins and exposes the OAuth challenge to allowed clients", async () => {
  const handle = createCannyHandler(env, authorization());
  assert.equal((await handle(new Request(url, { method: "OPTIONS", headers: { Origin: "https://attacker.example" } }))).status, 403);
  const preflight = await handle(new Request(url, { method: "OPTIONS", headers: { Origin: "https://client.example.com" } }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://client.example.com");
  const challenge = await handle(request("tools/list", {}, null, { Origin: "https://client.example.com" }));
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get("access-control-expose-headers"), /WWW-Authenticate/);
  assert.equal(challenge.headers.get("cache-control"), "no-store");
});

test("Worker routes Canny before Azure DevOps initialization and fails closed without the broker", async () => {
  const response = await worker.fetch(request(), { ...env });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "oauth_broker_required" });
});
