import { decodeJwt } from "jose";

export function installNetworkMock(jwks) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : (input.url ?? input.href));
    if (url.hostname === "login.microsoftonline.com" && url.pathname.endsWith("/keys")) return Response.json(jwks);
    if (url.hostname === "login.microsoftonline.com" && url.pathname.endsWith("/token")) {
      const body = new URLSearchParams(init.body);
      if (body.get("requested_token_use") !== "on_behalf_of") throw new Error("Expected a delegated exchange");
      const scope = body.get("scope");
      if (!["https://graph.microsoft.com/.default", "499b84ac-1321-427f-aa17-267ca6975798/.default"].includes(scope)) throw new Error("Unexpected downstream audience");
      return Response.json({
        access_token: `${scope.startsWith("https://graph") ? "graph" : "ado"}-${decodeJwt(body.get("assertion")).oid}`,
        expires_in: 3600,
      });
    }
    if (url.hostname === "graph.microsoft.com") {
      if (!url.pathname.startsWith("/v1.0/me/todo/lists")) throw new Error("Unexpected Graph path");
      return Response.json({
        value: [
          {
            id: "synthetic-list",
            displayName: "Test",
            syntheticAuth: new Headers(init.headers).get("authorization"),
          },
        ],
      });
    }
    if (url.hostname === "dev.azure.com") return Response.json({ downstreamAuthorization: new Headers(init.headers).get("authorization") });
    if (url.hostname === "127.0.0.1") return originalFetch(input, init);
    throw new Error(`Unexpected external request to ${url.origin}`);
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

if (process.env.TODO_TEST_JWKS) installNetworkMock(JSON.parse(process.env.TODO_TEST_JWKS));
