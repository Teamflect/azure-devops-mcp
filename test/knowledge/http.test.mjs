import assert from "node:assert/strict";
import { test } from "node:test";
import { createKnowledgeEndpoint } from "../../dist/knowledge/endpoint.js";
import { KnowledgeClient, search } from "../../dist/knowledge/restored.js";
import worker from "../../dist/worker.js";

const url = "https://mcp.example.com/knowledge/mcp";
const site = "https://teambleecom.sharepoint.com/sites/TeamflectKnowledge";
const env = { KNOWLEDGE_MCP_PUBLIC_URL: url, KNOWLEDGE_MCP_ALLOWED_ORIGINS: "https://client.example.com" };
const request = (method = "tools/list", params = {}, token = "valid", extra = {}) =>
  new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream", ...(token ? { Authorization: "Bearer " + token } : {}), ...extra },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
function authorization(extra = {}) {
  return {
    resource: new URL(url),
    metadata: () => undefined,
    authenticate: async (value) =>
      value === "Bearer valid"
        ? { authInfo: { token: "valid", clientId: "client", scopes: ["knowledge.access"], extra: { organizationMember: true, subject: "verified-employee", ...extra } } }
        : { response: new Response(null, { status: 401 }) },
    getDownstreamToken: async () => "sharepoint-only-token",
  };
}
const row = (overrides = {}) => ({
  Id: 1,
  Title: "Product ownership",
  FileRef: "/sites/TeamflectKnowledge/SitePages/Product/Ownership.aspx",
  Modified: "2026-11-24",
  File: { Level: 1 },
  OData__UIVersionString: "1.0",
  CanvasContent1: '<div data-sp-rte=""><h2>Product</h2><p>Product owns roadmap decisions.</p></div>',
  ...overrides,
});

test("Knowledge remains opt-in and rejects conflicting resources", () => {
  assert.equal(createKnowledgeEndpoint({}), undefined);
  const ep = createKnowledgeEndpoint(env);
  assert.ok(ep.matches("/knowledge/mcp"));
  assert.ok(ep.matches("/.well-known/oauth-protected-resource/knowledge/mcp"));
  assert.ok(!ep.matches("/mcp"));
  for (const suffix of ["/", "/mcp", "/oauth/token", "/authorize", "/.well-known/test", "/knowledge/mcp?x=1", "/knowledge/mcp#fragment"])
    assert.throws(() => createKnowledgeEndpoint({ ...env, KNOWLEDGE_MCP_PUBLIC_URL: "https://mcp.example.com" + suffix }), /distinct HTTPS/);
  assert.throws(() => createKnowledgeEndpoint(env, { ...authorization(), resource: new URL("https://other.example/mcp") }), /distinct HTTPS/);
});

test("Worker dispatches Knowledge before DevOps initialization and fails closed", async () => {
  const response = await worker.fetch(request(), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "oauth_broker_required" });
  assert.equal((await createKnowledgeEndpoint(env, authorization()).handle(request("tools/list", {}, null))).status, 401);
  for (const extra of [{ organizationMember: false }, { organizationMember: "true" }, { subject: undefined }, { subject: "" }])
    assert.equal((await createKnowledgeEndpoint(env, authorization(extra)).handle(request())).status, 403);
});

test("browser origins cannot bypass authentication", async () => {
  const ep = createKnowledgeEndpoint(env, authorization());
  assert.equal((await ep.handle(request("tools/list", {}, "valid", { Origin: "https://attacker.example" }))).status, 403);
  const options = await ep.handle(new Request(url, { method: "OPTIONS", headers: { Origin: "https://client.example.com" } }));
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("Access-Control-Allow-Origin"), "https://client.example.com");
});

test("eight original tools and canonical published page reads survive recovery", async () => {
  let calls = 0;
  const ep = createKnowledgeEndpoint(env, authorization(), async (target, init) => {
    calls++;
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer sharepoint-only-token");
    assert.ok(target.startsWith(site + "/_api/"));
    return Response.json({ value: [row()] });
  });
  const init = await ep.handle(request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "recovery-test", version: "1" } }));
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("mcp-session-id"), null);
  assert.equal((await init.json()).result.serverInfo.name, "Teamflect Knowledge");
  const tools = (await (await ep.handle(request())).json()).result.tools;
  assert.equal(tools.length, 8);
  assert.equal(tools.find((t) => t.name === "knowledge_read_page").annotations.readOnlyHint, true);
  assert.equal(tools.find((t) => t.name === "knowledge_publish_page").annotations.readOnlyHint, false);
  const payload = await (await ep.handle(request("tools/call", { name: "knowledge_read_page", arguments: { idOrUrl: "page:1" } }))).json();
  assert.ok(!payload.result.isError, JSON.stringify(payload));
  const page = JSON.parse(payload.result.content[0].text);
  assert.equal(page.url, site + "/SitePages/Product/Ownership.aspx");
  assert.match(page.body, /Product owns roadmap decisions/);
  assert.equal(calls, 1);
});

test("foreign URLs and draft pages cannot be returned as published knowledge", async () => {
  let calls = 0;
  const client = new KnowledgeClient(
    async () => "unused",
    async () => {
      calls++;
      return Response.json({ value: [row({ OData__UIVersionString: "1.1", File: { Level: 2 } })] });
    }
  );
  for (const value of ["https://attacker.example/page.aspx", "https://teambleecom.sharepoint.com/sites/Other/SitePages/Home.aspx", site + "/SitePages/%252fsecret.aspx"])
    await assert.rejects(client.page(value), /configured|published/);
  assert.equal(calls, 0);
  await assert.rejects(client.page("page:1"), /published/);
});

function pageWrites({ existing = false, approvalRequired = false, rejectPublish = false } = {}) {
  let page = existing ? row({ CanvasContent1: "[]" }) : undefined;
  const writes = [];
  const db = { prepare: () => ({ bind: () => ({ run: async () => ({ meta: { changes: 1 } }) }) }) };
  const ep = createKnowledgeEndpoint({ ...env, KNOWLEDGE_RECEIPTS: db }, authorization(), async (target, init) => {
    const { pathname, searchParams } = new URL(target);
    if (init.method === "GET") {
      if (pathname.endsWith("/items")) return Response.json({ value: page ? [page] : [] });
      if (pathname.endsWith("/pages(1)")) {
        return Response.json({ ...page, AbsoluteUrl: site + page.FileRef.slice(new URL(site).pathname.length) }, { headers: { ETag: page.OData__UIVersionString } });
      }
      assert.equal(searchParams.get("$select"), "EnableModeration");
      return Response.json({ EnableModeration: approvalRequired });
    }
    const action = pathname.split("/").at(-1);
    writes.push(action);
    const data = init.body ? JSON.parse(init.body) : {};
    switch (action) {
      case "pages":
        page = row({ FileRef: "/sites/TeamflectKnowledge/SitePages/New.aspx", CanvasContent1: "[]", File: { Level: 2 }, OData__UIVersionString: "0.1" });
        return Response.json(page);
      case "checkoutpage":
        return new Response(null, { status: 204 });
      case "savepage":
        page = { ...page, ...data, File: { Level: 2 }, OData__UIVersionString: "1.1" };
        return new Response(null, { status: 204 });
      case "publish":
        assert.equal(new Headers(init.headers).get("if-match"), page.OData__UIVersionString);
        if (rejectPublish) return Response.json({}, { status: 403, headers: { SPRequestGuid: "publish-denied" } });
        page = { ...page, File: { Level: 1 }, OData__UIVersionString: "2.0" };
        return new Response(null, { status: 204 });
      default:
        assert.fail("Unexpected SharePoint write " + target);
    }
  });
  const call = async (name, args) => {
    const response = await ep.handle(request("tools/call", { name, arguments: args }));
    const { result } = await response.json();
    return { ...JSON.parse(result.content[0].text), isError: result.isError === true };
  };
  return { call, writes };
}

test("creating a page saves its initial body before publishing in the same call", async () => {
  const { call, writes } = pageWrites();
  const page = await call("knowledge_create_page", {
    title: "New handbook page",
    department: "company-wide",
    blocks: [{ kind: "paragraph", text: "The first page revision." }],
  });
  assert.equal(page.isError, false, page.error);
  assert.equal(page.status, "published");
  assert.equal(page.controls[0].body, "The first page revision.");
  assert.deepEqual(writes, ["pages", "savepage", "checkoutpage", "savepage", "publish"]);
});

test("editing saves and publishes in the same call", async () => {
  const { call, writes } = pageWrites({ existing: true });
  const { id, revision } = await call("knowledge_read_page_for_edit", { idOrUrl: "page:1" });
  const page = await call("knowledge_edit_page", { idOrUrl: id, revision, title: "Updated ownership", operations: [] });
  assert.equal(page.isError, false, page.error);
  assert.equal(page.status, "published");
  assert.equal(page.title, "Updated ownership");
  assert.deepEqual(writes, ["checkoutpage", "savepage", "publish"]);
});

test("approval rules and publish failures identify the saved page for recovery", async () => {
  for (const approvalRequired of [true, false]) {
    const { call, writes } = pageWrites({ approvalRequired, rejectPublish: true });
    const page = await call("knowledge_create_page", { title: "New handbook page", department: "company-wide" });
    assert.equal(page.isError, true);
    assert.match(page.error, /Saved page:1 .*Publication could not be confirmed/);
    if (approvalRequired) assert.match(page.error, /SharePoint page approval workflow/);
    else assert.equal(page.requestId, "publish-denied");
    assert.equal(writes.includes("publish"), !approvalRequired);
    const saved = await call("knowledge_read_page_for_edit", { idOrUrl: "page:1" });
    assert.equal(saved.status, "draft");
  }
});

test("continuations cannot send a SharePoint token to a different origin or collection", async () => {
  for (const next of ["https://attacker.example/items", site + "/_api/web/lists(guid'other')/items"]) {
    let calls = 0;
    const client = new KnowledgeClient(
      async () => "unused",
      async () => {
        calls++;
        return Response.json({ "value": [row()], "@odata.nextLink": next });
      }
    );
    await assert.rejects(client.pages(), /continuation collection/);
    assert.equal(calls, 1);
  }
});

test("search reports inaccessible decisions and binds cursors to their original query", async () => {
  const client = new KnowledgeClient(
    async () => "unused",
    async (target) => (target.includes("51cf1c09") ? Response.json({}, { status: 403 }) : Response.json({ value: [row()] }))
  );
  const result = await search(client, { query: "roadmap ownership", department: "Product" });
  assert.equal(result.results.length, 1);
  assert.equal(result.decisionRegister, "unavailable");
  assert.deepEqual(result.unavailable, ["product_decisions"]);
  await assert.rejects(search(client, { query: "different", cursor: "0000000000000000.10" }), /same search/);
});
