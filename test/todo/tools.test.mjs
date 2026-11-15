import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GraphClient } from "../../dist/todo/graph.js";
import { createTodoServer } from "../../dist/todo/tools.js";

async function harness(t) {
  const requests = [];
  const graph = new GraphClient(
    async () => "synthetic-graph-token",
    async (url, init) => {
      const body = init.body === undefined ? undefined : JSON.parse(init.body);
      requests.push({ url: new URL(url), method: init.method, body });
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      return Response.json(init.method === "GET" ? { value: [] } : { id: "new-item", ...body });
    }
  );
  const server = createTodoServer(graph);
  const client = new Client({ name: "tools-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return { client, requests };
}

test("serializes all 15 tools with accurate read/write/destructive annotations", async (t) => {
  const { client } = await harness(t);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 15);
  assert.equal(new Set(tools.map((tool) => tool.name)).size, 15);
  for (const tool of tools) {
    assert.match(tool.name, /^todo_[a-z_]+$/);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.annotations.readOnlyHint, /todo_(list_|get_)/.test(tool.name));
    assert.equal(tool.annotations.destructiveHint, tool.name.startsWith("todo_delete_"));
  }
  const create = tools.find((tool) => tool.name === "todo_create_task");
  assert.ok(create.inputSchema.required.includes("title"));
  assert.ok(create.inputSchema.properties.dueDateTime);
});

test("all tools use their intended Graph routes and verbs", async (t) => {
  const { client, requests } = await harness(t);
  const root = "/v1.0/me/todo/lists";
  for (const [name, args, method, path] of [
    ["todo_list_lists", {}, "GET", root],
    ["todo_get_list", { listId: "list" }, "GET", `${root}/list`],
    ["todo_create_list", { displayName: "Test" }, "POST", root],
    ["todo_rename_list", { listId: "list", displayName: "Renamed" }, "PATCH", `${root}/list`],
    ["todo_delete_list", { listId: "list" }, "DELETE", `${root}/list`],
    ["todo_list_tasks", { listId: "list" }, "GET", `${root}/list/tasks`],
    ["todo_get_task", { listId: "list", taskId: "task" }, "GET", `${root}/list/tasks/task`],
    ["todo_create_task", { listId: "list", title: "Test" }, "POST", `${root}/list/tasks`],
    ["todo_update_task", { listId: "list", taskId: "task", importance: "high" }, "PATCH", `${root}/list/tasks/task`],
    ["todo_complete_task", { listId: "list", taskId: "task" }, "PATCH", `${root}/list/tasks/task`],
    ["todo_delete_task", { listId: "list", taskId: "task" }, "DELETE", `${root}/list/tasks/task`],
    ["todo_list_checklist_items", { listId: "list", taskId: "task" }, "GET", `${root}/list/tasks/task/checklistItems`],
    ["todo_create_checklist_item", { listId: "list", taskId: "task", displayName: "Step" }, "POST", `${root}/list/tasks/task/checklistItems`],
    [
      "todo_update_checklist_item",
      {
        listId: "list",
        taskId: "task",
        checklistItemId: "step",
        isChecked: true,
      },
      "PATCH",
      `${root}/list/tasks/task/checklistItems/step`,
    ],
    ["todo_delete_checklist_item", { listId: "list", taskId: "task", checklistItemId: "step" }, "DELETE", `${root}/list/tasks/task/checklistItems/step`],
  ]) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, `${name}: ${JSON.stringify(result)}`);
    const last = requests.at(-1);
    assert.equal(last.method, method, name);
    assert.equal(last.url.pathname, path, name);
    if (last.body) assert.equal(last.body.listId, undefined);
  }
});

test("task reads can exclude completed tasks without changing the default or a continuation URL", async (t) => {
  const { client, requests } = await harness(t);
  for (const includeCompleted of [undefined, true, false]) {
    const result = await client.callTool({
      name: "todo_list_tasks",
      arguments: { listId: "list", top: 1, ...(includeCompleted === undefined ? {} : { includeCompleted }) },
    });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(requests.at(-1).url.searchParams.get("$filter"), includeCompleted === false ? "status ne 'completed'" : null);
  }
  const cursor = "https://graph.microsoft.com/v1.0/me/todo/lists/list/tasks?$filter=status%20ne%20%27completed%27&$skiptoken=A%2BB%3D&$top=1";
  const result = await client.callTool({ name: "todo_list_tasks", arguments: { listId: "list", cursor, top: 20, includeCompleted: true } });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(requests.at(-1).url.href, cursor);
});

test("preserves explicit date/time zones, enables reminders, and escapes plain notes", async (t) => {
  const { client, requests } = await harness(t);
  const time = {
    dateTime: "2026-11-02T09:00:00",
    timeZone: "Turkey Standard Time",
  };
  const response = await client.callTool({
    name: "todo_create_task",
    arguments: {
      listId: "list",
      title: "Follow up",
      notes: "a < b & c\nSecond line",
      dueDateTime: time,
      reminderDateTime: time,
      sourceUrl: "https://dev.azure.com/org/project/_workitems/edit/123",
      sourceName: "Azure DevOps",
    },
  });
  assert.ok(!response.isError, JSON.stringify(response));
  const { body } = requests.at(-1);
  assert.deepEqual(body.dueDateTime, time);
  assert.deepEqual(body.reminderDateTime, time);
  assert.equal(body.isReminderOn, true);
  assert.deepEqual(body.body, {
    contentType: "html",
    content: "a &lt; b &amp; c<br>Second line",
  });
  assert.equal(body.linkedResources[0].applicationName, "Azure DevOps");
});

test("updates only requested properties and supports clearing dates and notes", async (t) => {
  const { client, requests } = await harness(t);
  await client.callTool({
    name: "todo_update_task",
    arguments: {
      listId: "list",
      taskId: "task",
      dueDateTime: null,
      reminderDateTime: null,
      notes: "",
    },
  });
  assert.deepEqual(requests.at(-1).body, {
    dueDateTime: null,
    reminderDateTime: null,
    isReminderOn: false,
    body: { contentType: "html", content: "" },
  });
  await client.callTool({
    name: "todo_complete_task",
    arguments: { listId: "list", taskId: "task" },
  });
  assert.deepEqual(requests.at(-1).body, { status: "completed" });
});

test("rejects invalid dates, ambiguous empty edits, and reminder inconsistencies before Graph writes", async (t) => {
  const { client, requests } = await harness(t);
  for (const [name, args] of [
    ["todo_update_task", { listId: "list", taskId: "task" }],
    ["todo_update_checklist_item", { listId: "list", taskId: "task", checklistItemId: "step" }],
    ["todo_create_task", { listId: "list", title: "Task", isReminderOn: true }],
    [
      "todo_update_task",
      {
        listId: "list",
        taskId: "task",
        reminderDateTime: null,
        isReminderOn: true,
      },
    ],
    [
      "todo_create_task",
      {
        listId: "list",
        title: "Task",
        dueDateTime: { dateTime: "2026-02-31T09:00:00", timeZone: "UTC" },
      },
    ],
    [
      "todo_create_task",
      {
        listId: "list",
        title: "Task",
        dueDateTime: { dateTime: "2026-11-02T09:00:00Z", timeZone: "UTC" },
      },
    ],
    ["todo_create_task", { listId: "list", title: "Task", sourceUrl: "javascript:alert(1)" }],
  ]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
  }
  assert.equal(requests.length, 0);
});
