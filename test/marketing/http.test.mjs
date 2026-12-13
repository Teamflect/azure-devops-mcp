import assert from "node:assert/strict";
import { test } from "node:test";
import { createMarketingEndpoint } from "../../dist/marketing/endpoint.js";
import worker from "../../dist/worker.js";

const url = "https://mcp.example.com/marketing/mcp";
const env = { MARKETING_MCP_PUBLIC_URL: url };
const dates = { from: "2026-11-10", to: "2026-11-16" };
const reserved = ["/mcp", "/todo/mcp", "/canny/mcp", "/knowledge/mcp"];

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

function client(binding) {
  const { handle } = createMarketingEndpoint({ ...env, MARKETING_INSIGHTS: binding }, reserved, oauth());
  async function send(method, params) {
    const response = await handle(request(method, params));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.ok(body.result, JSON.stringify(body));
    return body.result;
  }
  const call = (name, args) => send("tools/call", { name: "marketing_" + name, arguments: args });
  return { send, call };
}

test("discovery maps the current catalogue to read-only tools, preserving future entries without arbitrary RPC access", async () => {
  const catalogue = {
    tools: [{ name: "getReport" }, { name: "getSearchTerms" }, { name: "futureRead", what: "A new report" }],
    funnels: [{ id: "newFlow", available: true }],
    dimensions: { devices: ["sample"] },
    freshness: { rollups: "daily" },
  };
  const { send, call } = client({ describeData: async () => catalogue });
  const { instructions } = await send("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  for (const phrase of ["marketing_describe_data first", "missingDays", "warnings", "no minimum cohort size", "Never join", "270 days", "90"]) assert.ok(instructions.includes(phrase));
  const { tools } = await send("tools/list");
  assert.equal(tools.length, 23);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(
      tool.inputSchema.required ?? [],
      tool.name === "marketing_describe_data" ? [] : ["from", "to", ...Object.keys(tool.inputSchema.properties).filter((key) => ["kind", "event", "funnel", "by"].includes(key))]
    );
  }
  const data = JSON.parse((await call("describe_data", {})).content[0].text);
  assert.deepEqual(data, {
    ...catalogue,
    tools: [
      { name: "getReport", mcpTools: ["marketing_get_traffic", "marketing_get_pages", "marketing_get_events"] },
      { name: "getSearchTerms", mcpTools: ["marketing_get_search_terms"] },
      { name: "futureRead", what: "A new report", mcpTools: [] },
    ],
  });
  assert.ok(!tools.some(({ name }) => name === "marketing_future_read"));
});

test("drop-offs, US calendar sessions and repeat visitors without conversion use distinct binding methods and units", async () => {
  const calls = [];
  const { call } = client({
    async findDropoffs(...args) {
      calls.push(["findDropoffs", ...args]);
      return { unit: "sessions", unavailableFunnels: ["partial"], dropoffs: [{ funnel: "newFlow" }] };
    },
    async getFunnel(...args) {
      calls.push(["getFunnel", ...args]);
      return { unit: "sessions", included: "sample sessions", complete: false, missingDays: [dates.to] };
    },
    async analyzeCohort(...args) {
      calls.push(["analyzeCohort", ...args]);
      return { unit: "sessions", cohort: { sessions: 3 } };
    },
    async analyzeVisitors(...args) {
      calls.push(["analyzeVisitors", ...args]);
      return { unit: "visitors", cohortSize: 4, pages: { visitorsWithPagePaths: 2 }, clicks: { unavailable: "partial" } };
    },
  });
  const read = async (name, args) => JSON.parse((await call(name, { ...dates, ...args })).content[0].text);
  const ranking = await read("find_dropoffs");
  assert.deepEqual(ranking.unavailableFunnels, ["partial"]);
  assert.deepEqual(await read("get_funnel", { funnel: ranking.dropoffs[0].funnel }), { unit: "sessions", included: "sample sessions", complete: false, missingDays: [dates.to] });
  const sessions = { country: ["US"], visitedPagePrefix: ["/calendar"] };
  const visitors = { minSessions: 2, converted: false };
  assert.deepEqual(await read("analyze_cohort", { filter: sessions }), { unit: "sessions", cohort: { sessions: 3 } });
  assert.deepEqual(await read("analyze_visitors", { filter: visitors }), { unit: "visitors", cohortSize: 4, pages: { visitorsWithPagePaths: 2 }, clicks: { unavailable: "partial" } });
  assert.deepEqual(calls, [
    ["findDropoffs", dates.from, dates.to],
    ["getFunnel", "newFlow", dates.from, dates.to],
    ["analyzeCohort", sessions, dates.from, dates.to],
    ["analyzeVisitors", visitors, dates.from, dates.to],
  ]);
});

test("the remaining tools preserve argument order, defaults, new events, dimensions and coverage", async () => {
  const range = [dates.from, dates.to];
  const filter = { channel: ["Example"], didEvent: ["future_action"], includeSuspect: false };
  const options = { compare: true, events: ["future_action"] };
  const cases = [
    ...["traffic", "pages", "events"].map((report) => ["get_" + report, "getReport", {}, [report, ...range]]),
    ["get_breakdown", "getBreakdown", { by: "futureDimension", filter, options }, ["futureDimension", filter, ...range, options]],
    ["get_breakdown", "getBreakdown", { by: "device" }, ["device", {}, ...range, {}]],
    ["list_events", "listEvents", { options: { prefix: "future", limit: 200 } }, [{ prefix: "future", limit: 200 }, ...range]],
    ["get_event_detail", "getEventDetail", { event: "future_action" }, ["future_action", ...range]],
    ["get_forms", "getForms", {}, range],
    ["get_popups", "getPopups", { options: { type: "example" } }, [{ type: "example" }, ...range]],
    ["get_navbar", "getNavbar", {}, [{}, ...range]],
    ["get_copied_text", "getCopiedText", { options: { limit: 100 } }, [{ limit: 100 }, ...range]],
    ["get_search_terms", "getSearchTerms", { options: { limit: 8 } }, [{ limit: 8 }, ...range]],
    ["get_page_stats", "getPageStats", { kind: "blog", options: { pathPrefix: "/sample" } }, ["blog", { pathPrefix: "/sample" }, ...range]],
    ["get_session_breakdown", "getSessionBreakdown", { by: "newSplit", options: { includeSuspect: true } }, ["newSplit", { includeSuspect: true }, ...range]],
    ["get_notes", "getNotes", {}, range],
    ["get_site_changes", "getSiteChanges", { options: { limit: 200 } }, [{ limit: 200 }, ...range]],
    ["get_ai_leads", "getAiLeads", {}, [{}, ...range]],
    ["get_identity", "getIdentity", {}, range],
    ["get_hubspot", "getHubspot", {}, range],
  ];
  for (const [tool, method, args, expected] of cases) {
    const { call } = client({ [method]: async (...received) => ({ received, complete: false, missingDays: [dates.to] }) });
    const reply = await call(tool, { ...dates, ...args });
    assert.equal(reply.isError, undefined, tool);
    assert.deepEqual(JSON.parse(reply.content[0].text), { received: expected, complete: false, missingDays: [dates.to] }, tool);
  }
});

test("strict schemas reject unknown keys, invalid types, list lengths, characters and out-of-range options before any RPC", async () => {
  let calls = 0;
  const { call } = client(
    new Proxy(
      {},
      {
        get: () => async () => {
          calls++;
          return {};
        },
      }
    )
  );
  for (const [tool, args] of [
    ["describe_data", dates],
    ["get_pages", { ...dates, property: "other" }],
    ["get_forms", { from: dates.from }],
    ["analyze_cohort", { ...dates, filter: { converted: true } }],
    ["analyze_cohort", { ...dates, filter: { country: Array(13).fill("US") } }],
    ["analyze_cohort", { ...dates, filter: { didEvent: Array(7).fill("click") } }],
    ["analyze_cohort", { ...dates, filter: { visitedPagePrefix: ["/test?x"] } }],
    ["analyze_visitors", { ...dates, filter: { converted: "false" } }],
    ["analyze_visitors", { ...dates, filter: { minActiveDays: 91 } }],
    ["analyze_visitors", { ...dates, filter: { stage: 4 } }],
    ["get_breakdown", { ...dates, by: "device", options: { events: Array(6).fill("click") } }],
    ["get_breakdown", { ...dates, by: "device", filter: { unknown: true } }],
    ["get_page_stats", { ...dates, kind: "other" }],
    ["get_search_terms", { ...dates, options: { prefix: "test" } }],
    ["get_search_terms", { ...dates, options: { limit: 101 } }],
    ["list_events", { ...dates, options: { limit: 201 } }],
  ]) {
    assert.equal((await call(tool, args)).isError, true, tool);
  }
  assert.equal(calls, 0);
});

test("Insights owns date and row limits. Long windows and warnings pass through, unexpected diagnostics stay private", async () => {
  const warnings = ["Try a shorter range or a filter."];
  const { call } = client({
    getReport: async (report, from, to) => ({ report, from, to, warnings }),
    analyzeVisitors: async (filter, from, to) => ({ filter, from, to, warnings }),
  });
  const rollup = { from: "2026-01-01", to: "2026-09-27" };
  const visitors = { from: "2026-01-01", to: "2026-03-31" };
  assert.deepEqual(JSON.parse((await call("get_pages", rollup)).content[0].text), { report: "pages", ...rollup, warnings });
  assert.deepEqual(JSON.parse((await call("analyze_visitors", visitors)).content[0].text), { filter: {}, ...visitors, warnings });
  for (const message of [
    "Invalid date: use YYYY-MM-DD (UTC) with from <= to",
    "This tool answers at most 90 days at a time",
    "This question reads more rows than one answer may. Ask for a shorter window or add a filter.",
    "Unknown funnel",
    "private upstream detail",
  ]) {
    const binding = client({
      getFunnel: async () => {
        throw new Error(message);
      },
    });
    const reply = await binding.call("get_funnel", { from: "2026-02-30", to: dates.to, funnel: "sample" });
    assert.equal(reply.isError, true);
    const { error } = JSON.parse(reply.content[0].text);
    if (message === "private upstream detail") assert.match(error, /^Marketing Insights could not/);
    else assert.equal(error, message);
  }
});
