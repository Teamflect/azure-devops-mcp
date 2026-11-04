import assert from "node:assert/strict";
import { test } from "node:test";
import { CannyClient, CannyError } from "../../dist/canny/client.js";

test("sends JSON to the fixed Canny API with the server key and unbound Workers fetch", async () => {
  const client = new CannyClient("workspace-secret", async function (url, init) {
    assert.equal(this, undefined);
    assert.equal(url, "https://canny.io/api/v1/posts/list");
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal);
    assert.deepEqual(JSON.parse(init.body), { apiKey: "workspace-secret", search: "calendar", skip: 25, limit: 25 });
    return Response.json({ posts: [{ id: "p" }], hasMore: true });
  });
  assert.deepEqual(await client.request("listPosts", { apiKey: "caller-key", search: "calendar", skip: 25, limit: 25 }), { posts: [{ id: "p" }], hasMore: true });
});

test("keeps pagination fields intact for v2 users, votes, comments and companies", async () => {
  const response = { items: [{ id: "one" }], cursor: "A+B=/opaque", hasNextPage: true };
  const seen = [];
  const client = new CannyClient("secret", async (url, init) => {
    seen.push(new URL(url).pathname);
    assert.equal(JSON.parse(init.body).cursor, response.cursor);
    return Response.json(response);
  });
  for (const operation of ["listUsers", "listVotes", "listComments", "listCompanies"]) assert.deepEqual(await client.request(operation, { cursor: response.cursor }), response);
  assert.deepEqual(seen, ["/api/v2/users/list", "/api/v2/votes/list", "/api/v2/comments/list", "/api/v2/companies/list"]);
});

test("does not follow redirects or disclose upstream errors, and never retries", async () => {
  for (const status of [302, 400, 401, 403, 429, 500]) {
    let calls = 0;
    const client = new CannyClient("workspace-secret", async (_url, init) => {
      calls++;
      assert.equal(init.redirect, "manual");
      return new Response("workspace-secret private-feedback", { status, headers: { "Location": "https://attacker.example/steal", "Retry-After": "30" } });
    });
    await assert.rejects(client.request("createPost", { title: "private-feedback" }), (error) => {
      assert.ok(error instanceof CannyError);
      assert.equal(error.status, status);
      assert.equal(error.retryAfter, 30);
      assert.doesNotMatch(error.message, /workspace-secret|private-feedback|attacker/);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test("handles Canny plain-text success and sanitizes 200-status errors or invalid bodies", async () => {
  for (const body of ["success", '"success"']) {
    assert.deepEqual(await new CannyClient("secret", async () => new Response(body)).request("updatePost"), { success: true });
  }
  for (const body of ['{"error":"workspace-secret private-feedback"}', "unexpected workspace-secret"]) {
    await assert.rejects(new CannyClient("workspace-secret", async () => new Response(body)).request("updatePost"), (error) => {
      assert.ok(error instanceof CannyError);
      assert.doesNotMatch(error.message, /workspace-secret|private-feedback/);
      return true;
    });
  }
});

test("sanitizes network failures and any credential echoed in successful data", async () => {
  await assert.rejects(
    new CannyClient("secret", async () => {
      throw new Error("secret-network-details");
    }).request("createPost"),
    (error) => {
      assert.match(error.message, /outcome may be unknown/);
      assert.doesNotMatch(error.message, /secret-network-details/);
      return true;
    }
  );
  assert.deepEqual(await new CannyClient("workspace-secret", async () => Response.json({ text: "echo workspace-secret" })).request("listBoards"), { text: "echo [redacted]" });
});

test("rejects missing keys and arbitrary operation paths before making requests", async () => {
  assert.throws(() => new CannyClient(" "), /required/);
  const client = new CannyClient("secret", async () => {
    assert.fail("Must not fetch");
  });
  await assert.rejects(client.request("https://attacker.example/api"), /Unsupported/);
  await assert.rejects(client.request("toString"), /Unsupported/);
});
