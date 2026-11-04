import assert from "node:assert/strict";
import { test } from "node:test";
import { GraphClient, GraphError, listPath, taskPath } from "../../dist/todo/graph.js";

test("encodes opaque IDs and rejects path traversal IDs", () => {
  assert.equal(taskPath("a/b+=", "c?#"), "/v1.0/me/todo/lists/a%2Fb%2B%3D/tasks/c%3F%23");
  assert.throws(() => listPath(".."));
  assert.throws(() => listPath(" "));
});

test("Graph redirects are rejected without forwarding the user's bearer token", async () => {
  const requests = [];
  const graph = new GraphClient(
    async () => "user-token",
    async (url, init) => {
      requests.push(url);
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 302, headers: { Location: "https://attacker.example/tasks" } });
    }
  );
  await assert.rejects(graph.request("GET", "/v1.0/me/todo/lists"), (error) => error instanceof GraphError && error.status === 302);
  assert.deepEqual(requests, ["https://graph.microsoft.com/v1.0/me/todo/lists"]);
});

test("only follows continuation URLs for the same Graph collection", async () => {
  let tokenCalls = 0;
  const graph = new GraphClient(
    async () => {
      tokenCalls++;
      return "graph-token";
    },
    async () => Response.json({ value: [] })
  );
  for (const cursor of [
    "https://attacker.example/v1.0/me/todo/lists",
    "http://graph.microsoft.com/v1.0/me/todo/lists",
    "https://graph.microsoft.com/v1.0/me/messages",
    "https://graph.microsoft.com/v1.0/users/other/todo/lists",
    "https://graph.microsoft.com/v1.0/me/todo/lists/other/tasks",
    "https://user:password@graph.microsoft.com/v1.0/me/todo/lists",
    "https://graph.microsoft.com/v1.0/me/todo/lists#fragment",
  ])
    await assert.rejects(graph.page("/v1.0/me/todo/lists", { cursor }));
  assert.equal(tokenCalls, 0);
});

test("preserves Graph paging tokens and returns continuation explicitly", async () => {
  const next = "https://graph.microsoft.com/v1.0/me/todo/lists?$skiptoken=A%2BB%3D";
  const seen = [];
  const graph = new GraphClient(
    async () => "graph-token",
    async function (url, init) {
      assert.equal(this, undefined, "Workers fetch must be called without a class receiver");
      seen.push(url);
      assert.equal(init.redirect, "manual");
      assert.equal(init.headers.Authorization, "Bearer graph-token");
      return seen.length === 1 ? Response.json({ "value": [{ id: "one" }], "@odata.nextLink": next }) : Response.json({ value: [{ id: "two" }] });
    }
  );
  assert.deepEqual(await graph.page("/v1.0/me/todo/lists", { top: 20 }), {
    items: [{ id: "one" }],
    nextCursor: next,
  });
  assert.deepEqual(await graph.page("/v1.0/me/todo/lists", { cursor: next, top: 10 }), { items: [{ id: "two" }] });
  assert.equal(seen[1], next);
  assert.equal(new URL(seen[0]).searchParams.get("$top"), "20");
});

test("rejects an unsafe nextLink from a server response", async () => {
  const graph = new GraphClient(
    async () => "token",
    async () =>
      Response.json({
        "value": [],
        "@odata.nextLink": "https://attacker.example/steal",
      })
  );
  await assert.rejects(graph.page("/v1.0/me/todo/lists"), /same Microsoft Graph/);
});

test("reports throttling without retrying writes or disclosing upstream content", async () => {
  let calls = 0;
  const graph = new GraphClient(
    async () => "token",
    async () => {
      calls++;
      return Response.json(
        {
          error: {
            code: "TooManyRequests",
            message: "secret-upstream-content",
          },
        },
        {
          status: 429,
          headers: { "Retry-After": "30", "request-id": "synthetic-request" },
        }
      );
    }
  );
  await assert.rejects(graph.request("POST", "/v1.0/me/todo/lists", { displayName: "Test" }), (error) => {
    assert.ok(error instanceof GraphError);
    assert.equal(error.retryAfter, "30");
    assert.equal(error.requestId, "synthetic-request");
    assert.doesNotMatch(error.message, /secret-upstream/);
    return true;
  });
  assert.equal(calls, 1);
});

test("handles bodyless deletes and does not forward bearer tokens on redirects", async () => {
  const graph = new GraphClient(
    async () => "token",
    async (_url, init) => {
      assert.equal(init.redirect, "manual");
      assert.equal(init.body, undefined);
      return new Response(null, { status: 204 });
    }
  );
  assert.deepEqual(await graph.request("DELETE", listPath("list")), {
    deleted: true,
  });
});
