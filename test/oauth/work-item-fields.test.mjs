// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { configureWorkItemTools } from "../../dist/tools/work-items.js";

const field = "Custom.HubspotCompanies";
const path = "/fields/" + field;
const domain = "/fields/Custom.Domain";
const company = { id: "30000000000", name: "Alpha & Beta" };
const snapshot = (raw, id = 7) => ({ id, rev: 12, fields: { "System.Id": id, [field]: raw } });
const revision = { op: "test", path: "/rev", value: 12 };

async function fixture(t, ...responses) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, { method, body, headers }) => {
    requests.push({ url: new URL(url), method, body: body && JSON.parse(body), headers });
    const next = responses.shift();
    return next instanceof Response ? next : Response.json(next ?? { id: 7 });
  });
  const server = new McpServer({ name: "ado", version: "1" });
  configureWorkItemTools(
    server,
    async () => "fixture",
    async () => ({ serverUrl: "https://dev.azure.com/example" }),
    () => "test",
    "bearer"
  );
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const call = (name, args) => client.callTool({ name, arguments: args });
  return { requests, call, update: (...updates) => call("wit_update_work_item", { id: 7, updates }) };
}

test("custom field discovery uses the requested type's picklists", async (t) => {
  const custom = { referenceName: "Custom.Domain", allowedValues: ["D1", "D2"] };
  const { requests, call } = await fixture(t, { value: [{ referenceName: "System.Title" }, custom] });
  const result = await call("wit_get_work_item_type", { workItemType: "User Story", customFieldsOnly: true });
  assert.deepEqual(JSON.parse(result.content[0].text).fields, [custom]);
  assert.equal(requests[0].url.pathname, "/example/Teamflect/_apis/wit/workitemtypes/User%20Story/fields");
  assert.equal(requests[0].url.searchParams.get("$expand"), "all");
});

test("custom values retain their types and remove omits value without an extra read", async (t) => {
  const { requests, update } = await fixture(t);
  const result = await update(
    { path: domain, value: "D2" },
    { path: "/fields/Custom.RelatedModule", value: "Admin Center" },
    { path: "/fields/Custom.Score", value: 0 },
    { path: "/fields/Custom.Flag", value: false },
    { path: "/fields/Custom.Other", op: "Remove" }
  );
  assert.ok(!result.isError);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "PATCH");
  assert.deepEqual(requests[0].body, [
    { op: "add", path: domain, value: "D2" },
    { op: "add", path: "/fields/Custom.RelatedModule", value: "Admin Center" },
    { op: "add", path: "/fields/Custom.Score", value: 0 },
    { op: "add", path: "/fields/Custom.Flag", value: false },
    { op: "remove", path: "/fields/Custom.Other" },
  ]);
});

test("adds and unlinks by ID in one guarded patch, retaining existing labels and entities", async (t) => {
  const { requests, update } = await fixture(t, { value: [snapshot("A &amp; B [10]; Old [20]")] });
  const result = await update({ path: domain, value: "D3" }, { path, value: { add: [{ id: "10", name: "Renamed" }, company], removeIds: ["20"] } });
  assert.ok(!result.isError);
  assert.deepEqual(requests[0].body, { ids: [7], fields: ["System.Id", field] });
  assert.equal(requests[1].headers.Authorization, "Bearer fixture");
  assert.deepEqual(requests[1].body, [revision, { op: "add", path: domain, value: "D3" }, { op: "add", path, value: "A &amp; B [10]; Alpha &amp; Beta [30000000000]" }]);
});

test("already linked IDs are a no-op, removing the last ID clears the field", async (t) => {
  const current = { value: [snapshot("Old [20]")] };
  const { requests, update } = await fixture(t, current, current);
  assert.ok(!(await update({ path, value: { add: [{ id: "20", name: "New" }] } })).isError);
  assert.equal(requests.length, 1);
  await update({ path, value: { removeIds: ["20"] } });
  assert.deepEqual(requests[2].body, [revision, { op: "remove", path }]);
});

test("rejects malformed current selections, missing revisions and ambiguous edits before writing", async (t) => {
  const current = { value: [snapshot("Old [20]")] };
  const { requests, update } = await fixture(t, { value: [snapshot("unrecognized; Old [20]")] }, { value: [{ id: 7, fields: {} }] }, current, current, current, current);
  for (const value of [
    { add: [company] },
    { add: [company] },
    "plain name",
    { add: [company], removeIds: [company.id] },
    { set: [company, company] },
    { add: [{ id: "10", name: "Fake [1]; Name" }] },
  ]) {
    assert.ok((await update({ path, value })).isError);
  }
  assert.ok((await update({ path: domain })).isError);
  assert.ok((await update({ path, value: { set: [{ id: "abc", name: "Example" }] } })).isError);
  assert.ok(requests.every((request) => request.url.pathname.endsWith("/workitemsbatch")));
});

test("a revision conflict is returned without retrying the write", async (t) => {
  const { requests, update } = await fixture(t, { value: [snapshot(undefined)] }, new Response("revision changed", { status: 412 }));
  const result = await update({ path, value: { set: [company] } });
  assert.ok(result.isError);
  assert.match(result.content[0].text, /412/);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body[0], revision);
});

test("create accepts custom fields and a complete selection", async (t) => {
  const { requests, call } = await fixture(t);
  const result = await call("wit_create_work_item", {
    workItemType: "Bug",
    fields: [
      { name: "System.Title", value: "Test" },
      { name: "Custom.Domain", value: "D1" },
      { name: field, value: { set: [company] } },
    ],
  });
  assert.ok(!result.isError);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "POST");
  assert.deepEqual(requests[0].body[2], { op: "add", path, value: "Alpha &amp; Beta [30000000000]" });
});

test("batch reads only affected IDs once and matches revisions by ID", async (t) => {
  const { requests, call } = await fixture(t, { value: [{ ...snapshot("Other [10]", 8), rev: 9 }, snapshot("Old [20]")] });
  const result = await call("wit_update_work_items_batch", {
    updates: [
      { id: 7, path, op: "Remove" },
      { id: 8, path, value: { add: [company] } },
      { id: 9, path: domain, value: "D1" },
    ],
  });
  assert.ok(!result.isError);
  assert.deepEqual(requests[0].body.ids, [7, 8]);
  assert.deepEqual(
    requests[1].body.map((item) => item.body),
    [
      [revision, { op: "remove", path }],
      [
        { ...revision, value: 9 },
        { op: "add", path, value: "Other [10]; Alpha &amp; Beta [30000000000]" },
      ],
      [{ op: "add", path: domain, value: "D1" }],
    ]
  );
});

test("mixed batches identify skipped items and keep the remaining responses in submission order", async (t) => {
  const { requests, call } = await fixture(t, { value: [snapshot("Old [20]")] }, [{ code: 200 }]);
  const result = await call("wit_update_work_items_batch", {
    updates: [
      { id: 7, path, value: { removeIds: ["99"] } },
      { id: 8, path: domain, value: "D1" },
    ],
  });
  assert.deepEqual(JSON.parse(result.content[0].text), { unchanged: [7], submitted: [8], result: [{ code: 200 }] });
  assert.equal(requests[1].body.length, 1);
  assert.match(requests[1].body[0].uri, /workitems\/8\?/);
});

const planning = [
  ["Domain", "Custom.Domain", "D2"],
  ["Related Module", "Custom.RelatedModule", "Goals/OKRs"],
  ["Tshirt", "Custom.Tshirt", "L (21)"],
  ["QA Effort", "Custom.QAEffort", "M (8,13)"],
  ["Priority", "Microsoft.VSTS.Common.Priority", 1],
  ["Release date", "Custom.Releasedate", "2026-12-25T00:00:00Z"],
  ["Tier", "Custom.Productmarketing", "T4 Silent"],
];

test("Planning discovery shows available fields in form order, including Priority and the Tier picklist", async (t) => {
  const tier = { name: "Product marketing", referenceName: "Custom.Productmarketing", allowedValues: ["T3 Minor", "T4 Silent"] };
  const priority = { referenceName: "Microsoft.VSTS.Common.Priority" };
  const { call } = await fixture(t, { value: [tier, { referenceName: "Custom.QAEffortHours" }, priority, { referenceName: "Custom.Release" }] });
  const result = await call("wit_get_work_item_type", { workItemType: "User Story", planningFieldsOnly: true });
  assert.deepEqual(JSON.parse(result.content[0].text).fields, [
    { ...priority, label: "Priority" },
    { ...tier, label: "Tier" },
  ]);
});

test("Planning labels resolve to the same seven fields on create, update and batch update", async (t) => {
  const { requests, call, update } = await fixture(t);
  const fields = planning.map(([name, , value]) => ({ name, value }));
  const updates = fields.map(({ name, value }) => ({ path: "/fields/" + name, value }));
  const expected = planning.map(([, ref, value]) => ({ op: "add", path: "/fields/" + ref, value }));
  await call("wit_create_work_item", { workItemType: "User Story", fields });
  await update(...updates);
  await call("wit_update_work_items_batch", { updates: updates.map((item) => ({ ...item, id: 7 })) });
  assert.deepEqual(requests[0].body, expected);
  assert.deepEqual(requests[1].body, expected);
  assert.deepEqual(requests[2].body[0].body, expected);
});

test("get, batch read and search accept Planning labels alongside reference names", async (t) => {
  const { requests, call } = await fixture(t, {}, { value: [] }, { workItems: [{ id: 7 }] }, { value: [] });
  const fields = ["System.Title", "Tier", "Priority", "QA Effort"];
  const refs = ["System.Title", "Custom.Productmarketing", "Microsoft.VSTS.Common.Priority", "Custom.QAEffort"];
  await call("wit_get_work_item", { id: 7, fields });
  await call("wit_get_work_items_batch_by_ids", { ids: [7], fields });
  await call("wit_search_work_items", { fields });
  assert.equal(requests[0].url.searchParams.get("fields"), refs.join(","));
  assert.deepEqual(requests[1].body.fields, refs);
  assert.deepEqual(requests[3].body.fields, refs);
});
