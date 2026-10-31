import { decodeJwt } from "jose";

// Only synthetic keys and tokens are used. Unexpected external requests fail the test.
export function installNetworkMock(jwks) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : (input.url ?? input.href));
    if (url.hostname === "login.microsoftonline.com" && url.pathname.endsWith("/keys")) return Response.json(jwks);
    if (url.hostname === "login.microsoftonline.com" && url.pathname.endsWith("/token")) {
      const body = new URLSearchParams(init.body);
      if (body.get("requested_token_use") !== "on_behalf_of" || body.get("scope") !== "499b84ac-1321-427f-aa17-267ca6975798/.default") {
        throw new Error("Expected a delegated Azure DevOps token exchange");
      }
      const { oid } = decodeJwt(body.get("assertion"));
      return Response.json({ access_token: `ado-${oid}`, expires_in: 3600 });
    }
    if (url.hostname === "dev.azure.com") {
      return Response.json({ downstreamAuthorization: new Headers(init.headers).get("authorization") });
    }
    if (url.hostname === "127.0.0.1") return originalFetch(input, init);
    throw new Error(`Unexpected external request to ${url.origin}`);
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

if (process.env.OAUTH_TEST_JWKS) installNetworkMock(JSON.parse(process.env.OAUTH_TEST_JWKS));
