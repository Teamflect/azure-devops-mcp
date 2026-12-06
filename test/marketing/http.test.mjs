import assert from "node:assert/strict";
import { test } from "node:test";
import { createMarketingEndpoint } from "../../dist/marketing/endpoint.js";
import worker from "../../dist/worker.js";

const url = "https://mcp.example.com/marketing/mcp";
const env = { MARKETING_MCP_PUBLIC_URL: url };
const validDates = { from: date(7), to: date(1) };
const reserved = ["/mcp", "/todo/mcp", "/canny/mcp", "/knowledge/mcp"];

function date(daysAgo) {
  return new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
}

function oauth(member = true) {
  return {
    resource: new URL(url),
    metadata: () => undefined,
    authenticate: async (header) =>
      header === "Bearer marketing-token"
        ? { authInfo: { token: "marketing-token", clientId: "test-client", scopes: ["marketing.access"], extra: { organizationMember: member } } }
        : { response: new Response(null, { status: 401 }) },
    getDownstreamToken: async () => assert.fail("Marketing reports use the service binding"),
  };
}

function request(method = "tools/list", params = {}, authorization = "Bearer marketing-token") {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream", "Authorization": authorization },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

test("Marketing Insights requires the OAuth broker, verified membership and its private service binding", async () => {
  const insights = { getReport: async () => assert.fail("No report should be read") };
  assert.equal(createMarketingEndpoint({}, reserved), undefined);
  for (const path of [...reserved, "/", "/oauth/token", "/authorize"]) {
    assert.throws(() => createMarketingEndpoint({ MARKETING_MCP_PUBLIC_URL: "https://mcp.example.com" + path }, reserved), /distinct HTTPS/);
  }
  assert.equal((await worker.fetch(request(), env)).status, 503);
  const endpoint = createMarketingEndpoint({ ...env, MARKETING_INSIGHTS: insights }, reserved, oauth());
  assert.equal((await endpoint.handle(request("tools/list", {}, ""))).status, 401);
  assert.equal((await createMarketingEndpoint({ ...env, MARKETING_INSIGHTS: insights }, reserved, oauth(false)).handle(request())).status, 403);
  assert.equal((await createMarketingEndpoint(env, reserved, oauth()).handle(request())).status, 503);
});

test("only the three read tools are exposed and call the named service with report and dates", async () => {
  const calls = [];
  const { handle } = createMarketingEndpoint(
    {
      ...env,
      MARKETING_INSIGHTS: {
        async getReport(...args) {
          calls.push(args);
          return { report: args[0], complete: false, missingDays: [args[2]] };
        },
      },
    },
    reserved,
    oauth()
  );
  const catalog = await (await handle(request())).json();
  assert.deepEqual(
    catalog.result.tools.map((tool) => tool.name),
    ["marketing_get_traffic", "marketing_get_pages", "marketing_get_events"]
  );
  assert.ok(catalog.result.tools.every((tool) => tool.annotations.readOnlyHint));
  for (const report of ["traffic", "pages", "events"]) {
    const response = await handle(request("tools/call", { name: "marketing_get_" + report, arguments: validDates }));
    assert.equal(response.headers.get("cache-control"), "no-store");
    const payload = await response.json();
    assert.equal(payload.result.isError, undefined);
    assert.deepEqual(JSON.parse(payload.result.content[0].text), { report, complete: false, missingDays: [validDates.to] });
  }
  assert.deepEqual(
    calls,
    ["traffic", "pages", "events"].map((report) => [report, validDates.from, validDates.to])
  );
});

test("rejects invalid or out-of-range dates and hides service diagnostics", async () => {
  let calls = 0;
  const { handle } = createMarketingEndpoint(
    {
      ...env,
      MARKETING_INSIGHTS: {
        async getReport() {
          calls++;
          throw new Error("private upstream detail");
        },
      },
    },
    reserved,
    oauth()
  );
  const query = (args) => handle(request("tools/call", { name: "marketing_get_pages", arguments: args }));
  for (const args of [
    { ...validDates, from: "2025-02-30" },
    { from: date(1), to: date(7) },
    { from: date(32), to: date(1) },
    { from: date(90), to: date(89) },
    { from: date(1), to: date(0) },
    { ...validDates, property: "ert" },
  ]) {
    const reply = await (await query(args)).json();
    assert.ok(reply.result?.isError || reply.error, JSON.stringify(reply));
  }
  assert.equal(calls, 0);
  const reply = await (await query(validDates)).json();
  assert.equal(reply.result.isError, true);
  assert.ok(!JSON.stringify(reply).includes("private upstream detail"));
  assert.equal(calls, 1);
});
