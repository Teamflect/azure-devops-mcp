import assert from "node:assert/strict";
import { test, after } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../../dist/worker.js";
import { installNetworkMock } from "./network.mjs";
import { createTodoEndpoint } from "../../dist/todo/endpoint.js";

const tenant = "11111111-1111-4111-8111-111111111111";
const client = "22222222-2222-4222-8222-222222222222";
const adoClient = "44444444-4444-4444-8444-444444444444";
const env = {
  ADO_ORG: "synthetic-org",
  ADO_AUTH_TYPE: "oauth",
  ADO_TENANT_ID: tenant,
  ADO_CLIENT_ID: adoClient,
  ADO_CLIENT_SECRET: "synthetic-ado-secret",
  MCP_PUBLIC_URL: "https://todo.example.com/mcp",
  TODO_ENTRA_TENANT_ID: tenant,
  TODO_ENTRA_CLIENT_ID: client,
  TODO_ENTRA_CLIENT_SECRET: "synthetic-secret",
  TODO_MCP_PUBLIC_URL: "https://todo.example.com/todo/mcp",
  TODO_MCP_ALLOWED_ORIGINS: "https://client.example.com",
};
const keys = await generateKeyPair("RS256");
const jwks = {
  keys: [
    {
      ...(await exportJWK(keys.publicKey)),
      kid: "test",
      alg: "RS256",
      use: "sig",
    },
  ],
};
const restore = installNetworkMock(jwks);
after(restore);

async function token(user = "user-a", overrides = {}) {
  return new SignJWT({
    iss: `https://login.microsoftonline.com/${tenant}/v2.0`,
    aud: client,
    tid: tenant,
    oid: user,
    sub: user,
    azp: client,
    scp: "access_as_user",
    ver: "2.0",
    ...overrides,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
}

function request(url, bearer, method = "tools/list", params = {}) {
  return new Request(url, {
    method: "POST",
    headers: {
      "accept": "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-11-25",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
}

async function exercise(call, url) {
  const unsigned = await call(request(`${url}?pat=ignored`));
  assert.equal(unsigned.status, 401);
  assert.match(unsigned.headers.get("www-authenticate"), /oauth-protected-resource\/todo\/mcp/);
  const graphToken = await token("user-a", {
    aud: "00000003-0000-0000-c000-000000000000",
  });
  assert.equal((await call(request(url, graphToken))).status, 401);
  const wrongTenant = await token("user-a", {
    tid: "33333333-3333-4333-8333-333333333333",
  });
  assert.equal((await call(request(url, wrongTenant))).status, 401);
  assert.equal((await call(request(url, await token("user-a", { scp: "unrelated" })))).status, 403);
  const a = await token();
  const b = await token("user-b");
  const init = await call(
    request(url, a, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "http-test", version: "1" },
    })
  );
  assert.equal(init.status, 200);
  assert.equal((await init.json()).result.serverInfo.name, "Microsoft To Do");
  assert.equal(init.headers.get("mcp-session-id"), null);
  const discovery = await call(request(url, a));
  assert.equal((await discovery.json()).result.tools.length, 15);
  const observed = await Promise.all(
    [a, b, a].map(async (bearer) => {
      const response = await call(
        request(url, bearer, "tools/call", {
          name: "todo_list_lists",
          arguments: {},
        })
      );
      assert.equal(response.status, 200);
      const { result } = await response.json();
      assert.ok(!result.isError, JSON.stringify(result));
      return JSON.parse(result.content[0].text).items[0].syntheticAuth;
    })
  );
  assert.deepEqual(observed, ["Bearer graph-user-a", "Bearer graph-user-b", "Bearer graph-user-a"]);
  assert.equal((await call(new Request(url, { headers: { authorization: `Bearer ${a}` } }))).status, 405);
  const adoUrl = new URL("/mcp", url).href;
  const adoToken = await token("user-a", { aud: adoClient });
  assert.equal((await call(request(url, adoToken))).status, 401);
  assert.equal((await call(request(adoUrl, a))).status, 401);
  const adoTools = await call(request(adoUrl, adoToken));
  const catalog = (await adoTools.json()).result.tools;
  assert.ok(catalog.some((tool) => tool.name === "wit_list_backlogs"));
  assert.ok(catalog.every((tool) => !tool.name.startsWith("todo_")));
  const adoCall = await call(request(adoUrl, adoToken, "tools/call", { name: "wit_list_backlogs", arguments: { team: "test" } }));
  const adoResult = (await adoCall.json()).result;
  assert.ok(!adoResult.isError, JSON.stringify(adoResult));
  assert.equal(JSON.parse(adoResult.content[0].text).downstreamAuthorization, "Bearer ado-user-a");
  const rootMetadata = await call(new Request(new URL("/.well-known/oauth-protected-resource", url)));
  assert.equal((await rootMetadata.json()).resource, env.MCP_PUBLIC_URL);
}

test("To Do is opt-in and cannot occupy the Azure DevOps endpoint", async () => {
  assert.equal(createTodoEndpoint({}), undefined);
  assert.throws(() => createTodoEndpoint({ ...env, TODO_MCP_PUBLIC_URL: env.MCP_PUBLIC_URL }), /separate endpoint/);
  const disabled = { ...env, TODO_MCP_PUBLIC_URL: undefined };
  assert.equal((await worker.fetch(request(env.TODO_MCP_PUBLIC_URL), disabled)).status, 404);
});

test("To Do requests do not require Azure DevOps credentials", async () => {
  const todoOnly = Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("TODO_")));
  const response = await worker.fetch(request(env.TODO_MCP_PUBLIC_URL, await token()), todoOnly);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.tools.length, 15);
});

test("Worker: real OAuth validation, tool discovery and concurrent user isolation", async () => {
  const metadata = await worker.fetch(new Request("https://todo.example.com/.well-known/oauth-protected-resource/todo/mcp"), env);
  assert.equal(metadata.status, 200);
  assert.equal((await metadata.json()).resource, env.TODO_MCP_PUBLIC_URL);
  await exercise((req) => worker.fetch(req, env), env.TODO_MCP_PUBLIC_URL);
});

test("Worker: browser origin checks and authenticated challenge exposure", async () => {
  const blocked = await worker.fetch(
    new Request(env.TODO_MCP_PUBLIC_URL, {
      method: "OPTIONS",
      headers: { origin: "https://attacker.example.com" },
    }),
    env
  );
  assert.equal(blocked.status, 403);
  const preflight = await worker.fetch(
    new Request(env.TODO_MCP_PUBLIC_URL, {
      method: "OPTIONS",
      headers: { origin: "https://client.example.com" },
    }),
    env
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://client.example.com");
  const req = request(env.TODO_MCP_PUBLIC_URL);
  req.headers.set("origin", "https://client.example.com");
  const challenge = await worker.fetch(req, env);
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get("access-control-expose-headers"), /WWW-Authenticate/);
});

test("Node entry point serves the same authenticated protocol", { timeout: 15000 }, async (t) => {
  const child = spawn(
    process.execPath,
    [
      "--import",
      fileURLToPath(new URL("./network.mjs", import.meta.url)),
      "dist/index.js",
      "synthetic-org",
      "--transport",
      "http",
      "--authentication",
      "oauth",
      "--http-host",
      "127.0.0.1",
      "--http-port",
      "0",
    ],
    {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: {
        ...process.env,
        ...env,
        PORT: "0",
        HOST: "127.0.0.1",
        TODO_TEST_JWKS: JSON.stringify(jwks),
      },
      stdio: ["ignore", "ignore", "pipe"],
    }
  );
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Node server did not become ready")), 8000);
    let logs = "";
    child.stderr.on("data", (data) => {
      logs += data;
      for (const line of logs.split("\n")) {
        try {
          const info = JSON.parse(line);
          if (info.message === "Streamable HTTP transport listening") {
            clearTimeout(timeout);
            resolve(info.port);
            return;
          }
        } catch {
          /* Wait for a complete readiness line. */
        }
      }
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Node server exited (${code}): ${logs}`));
    });
  });
  const url = `http://127.0.0.1:${port}/todo/mcp`;
  const metadata = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource/todo/mcp`);
  assert.equal(metadata.status, 200);
  assert.equal((await metadata.json()).resource, env.TODO_MCP_PUBLIC_URL);
  await exercise((req) => fetch(req), url);
});
