import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CannyClient } from "../../dist/canny/client.js";
import { createCannyServer } from "../../dist/canny/tools.js";

async function harness(t, enableWrites = true, response) {
  const requests = [];
  const canny = new CannyClient("workspace-secret", async (url, init) => {
    requests.push({ path: new URL(url).pathname, body: JSON.parse(init.body) });
    return response ? response() : Response.json({ id: "result", hasMore: false });
  });
  const server = createCannyServer(canny, { enableWrites });
  const client = new Client({ name: "canny-tests", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return { client, requests };
}

test("discovers 12 read tools by default and 6 additional write tools only when enabled", async (t) => {
  const read = await harness(t, false);
  const readTools = (await read.client.listTools()).tools;
  assert.equal(readTools.length, 12);
  assert.ok(readTools.every((tool) => tool.annotations.readOnlyHint && !tool.annotations.destructiveHint));
  const full = await harness(t);
  const tools = (await full.client.listTools()).tools;
  assert.equal(tools.length, 18);
  assert.equal(new Set(tools.map((tool) => tool.name)).size, 18);
  for (const tool of tools) {
    assert.match(tool.name, /^canny_[a-z_]+$/);
    assert.equal(tool.inputSchema.type, "object");
    assert.ok(!JSON.stringify(tool.inputSchema).includes("apiKey"));
  }
  const denied = await read.client.callTool({ name: "canny_create_post", arguments: { authorID: "user", boardID: "board", title: "Test", details: "Description" } });
  assert.equal(denied.isError, true);
  assert.equal(read.requests.length, 0);
});

test("calls documented Canny routes with exact IDs and expected pagination defaults", async (t) => {
  const { client, requests } = await harness(t);
  for (const [name, args, path] of [
    ["canny_list_boards", {}, "/api/v1/boards/list"],
    ["canny_get_board", { id: "board" }, "/api/v1/boards/retrieve"],
    ["canny_list_posts", { search: "calendar", sort: "relevance", boardID: "board", skip: 50 }, "/api/v1/posts/list"],
    ["canny_get_post", { id: "post" }, "/api/v1/posts/retrieve"],
    ["canny_list_comments", { postID: "post", cursor: "next" }, "/api/v2/comments/list"],
    ["canny_list_votes", { postID: "post", cursor: "next" }, "/api/v2/votes/list"],
    ["canny_list_tags", { boardID: "board" }, "/api/v1/tags/list"],
    ["canny_list_categories", { boardID: "board" }, "/api/v1/categories/list"],
    ["canny_list_users", { cursor: "next" }, "/api/v2/users/list"],
    ["canny_get_user", { email: "user@example.com" }, "/api/v1/users/retrieve"],
    ["canny_list_companies", { search: "Acme" }, "/api/v2/companies/list"],
    ["canny_list_changelog", { status: "draft,published" }, "/api/v1/entries/list"],
    ["canny_create_post", { authorID: "user", boardID: "board", title: "Test", details: "Description" }, "/api/v1/posts/create"],
    ["canny_update_post", { postID: "post", details: "" }, "/api/v1/posts/update"],
    ["canny_change_post_status", { postID: "post", changerID: "admin", status: "planned" }, "/api/v1/posts/change_status"],
    ["canny_create_comment", { postID: "post", authorID: "admin", value: "Note", internal: true }, "/api/v1/comments/create"],
    ["canny_add_post_tag", { postID: "post", tagID: "tag" }, "/api/v1/posts/add_tag"],
    ["canny_remove_post_tag", { postID: "post", tagID: "tag" }, "/api/v1/posts/remove_tag"],
  ]) {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, `${name}: ${JSON.stringify(response)}`);
    assert.equal(requests.at(-1).path, path);
    for (const [key, value] of Object.entries(args)) assert.deepEqual(requests.at(-1).body[key], value);
  }
  assert.equal(requests.find((request) => request.path.endsWith("posts/list")).body.limit, 25);
  assert.deepEqual(requests.find((request) => request.path.endsWith("posts/update")).body, { postID: "post", details: "", apiKey: "workspace-secret" });
  for (const request of requests.filter((request) => /change_status|comments\/create/.test(request.path))) assert.equal(request.body.shouldNotifyVoters, false);
});

test("validates ambiguous identities, empty updates, search sorting and bounded inputs before requests", async (t) => {
  const { client, requests } = await harness(t);
  for (const [name, args] of [
    ["canny_get_user", {}],
    ["canny_get_user", { id: "user", email: "user@example.com" }],
    ["canny_update_post", { postID: "post" }],
    ["canny_list_posts", { sort: "relevance" }],
    ["canny_list_posts", { limit: 101 }],
    ["canny_list_changelog", { skip: 1001 }],
    ["canny_list_votes", { cursor: "" }],
    ["canny_create_post", { authorID: "user", boardID: "board", title: " ", details: "Description" }],
    ["canny_create_comment", { postID: "post", authorID: "admin", value: "Note" }],
  ])
    assert.equal((await client.callTool({ name, arguments: args })).isError, true, name);
  assert.equal(requests.length, 0);
});

test("returns actionable throttling metadata without exposing Canny's error body", async (t) => {
  const { client, requests } = await harness(t, true, () => Response.json({ error: "workspace-secret" }, { status: 429, headers: { "Retry-After": "42" } }));
  const response = await client.callTool({ name: "canny_create_post", arguments: { authorID: "user", boardID: "board", title: "Test", details: "Description" } });
  assert.equal(response.isError, true);
  assert.equal(JSON.parse(response.content[0].text).retryAfter, 42);
  assert.doesNotMatch(JSON.stringify(response), /workspace-secret/);
  assert.equal(requests.length, 1);
});
