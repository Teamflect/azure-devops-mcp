# Microsoft sign-in with one Entra application

The Cloudflare Worker handles OAuth for both Azure DevOps (`/mcp`) and Microsoft To Do (`/todo/mcp`). Use the existing **Teamflect DevOps MCP** Entra app for every MCP client. There is no separate Entra registration for Codex, ChatGPT, another MCP client, or each user.

## Entra settings

On the existing single-tenant application:

1. Under **Authentication → Add a platform → Web**, register exactly:
   `https://devopsmcp.teamflect.com/oauth/callback`
2. Keep delegated **Azure DevOps → user_impersonation** and **Microsoft Graph → Tasks.ReadWrite** permissions, and grant admin consent as required by your tenant.
3. Store the existing app secret in the Worker secret binding `ADO_CLIENT_SECRET`. The application ID and tenant ID remain the existing values.

The Worker uses authorization-code flow with PKCE, requests `openid profile offline_access` and the selected Microsoft API's scope, and validates Microsoft's ID token against the tenant, application and nonce. Microsoft signs the user in and redirects to the single Worker callback.

The previously configured Expose an API identifiers/scopes can stay. They are not required by this broker flow: MCP permissions are issued by the Worker, and Microsoft API permissions stay on the single Entra app. The `TODO_ENTRA_*` credentials are not needed in broker mode; both APIs use `ADO_*` credentials.

## Worker configuration

The prepared [configuration](../wrangler.oauth.example.toml) uses:

```toml
compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public"]

[vars]
ADO_AUTH_TYPE = "oauth"
ADO_TENANT_ID = "888a859c-c680-4344-ab07-24bd768bf73a"
ADO_CLIENT_ID = "3d5dce72-c00f-40cc-b196-1851ea2b4cde"
MCP_OAUTH_ISSUER = "https://devopsmcp.teamflect.com"
MCP_PUBLIC_URL = "https://devopsmcp.teamflect.com/mcp"
MCP_OAUTH_SCOPE = "devops.access"
TODO_MCP_PUBLIC_URL = "https://devopsmcp.teamflect.com/todo/mcp"
TODO_MCP_OAUTH_SCOPE = "todo.access"

[[kv_namespaces]]
binding = "OAUTH_KV"
id = "<oauth-kv-namespace-id>"
```

Create a dedicated Cloudflare KV namespace and fill its ID before deployment. Keep `ADO_ORG`, the existing Worker name and the custom domain route in the full configuration. `ADO_CLIENT_SECRET` is a secret binding, never a TOML variable. The existing `wrangler.toml` is not switched automatically.

The broker uses Cloudflare's maintained `@cloudflare/workers-oauth-provider` package. It supports Client ID Metadata Documents (CIMD) and Dynamic Client Registration (DCR), so compatible clients establish their OAuth identity automatically. CIMD requires the `global_fetch_strictly_public` flag for safe outbound metadata fetching.

## What happens when connecting

1. The MCP client discovers the Worker authorization server and registers automatically or uses its published client metadata document.
2. On first connection, the Worker asks the user to allow that client to access the selected API. It shows the client and callback destination, and remembers approval in a signed browser cookie.
3. The browser redirects to Microsoft using the one existing Entra application.
4. Microsoft returns to `/oauth/callback`. The Worker validates the browser-bound state, exchanges the code, validates the signed identity, and saves the Microsoft access and refresh tokens as encrypted grant properties in KV.
5. The Worker redirects back to the MCP client's validated callback with a one-use code. The client exchanges that code with PKCE for an opaque MCP token, not a Microsoft token.
6. MCP calls validate the token's exact resource, expiry and scope, then use only that connection's saved Microsoft access token for the selected API. Refreshing the MCP connection refreshes and rotates the saved Microsoft credentials. Revoked Microsoft grants require signing in again.

The two endpoints issue separate resource-bound MCP grants. The same Entra app and Microsoft SSO serve both. Microsoft tokens and refresh tokens are never returned to the MCP client. Local MCP refresh tokens rotate; revocation invalidates the grant. Microsoft refresh tokens remain encrypted in grant storage and are excluded from access-token properties passed to tool handlers.

Authorization UI and Microsoft state use browser-bound, expiring encrypted transactions from the provider. Invalid clients, callback changes, missing cookies, nonce mismatches and wrong-resource tokens are rejected. Cloudflare KV is eventually consistent, so simultaneous uses of one state handle are not globally atomic. PKCE, short lifetimes and browser binding apply in addition to storage checks.

Invocation URL logging is disabled in the prepared broker deployment because callback query strings contain codes. No Microsoft tokens, task data, raw upstream errors or client secrets are logged by the broker.

## Connect Codex and ChatGPT

After deployment, add these URLs as separate MCP connections:

- Azure DevOps: `https://devopsmcp.teamflect.com/mcp`
- Microsoft To Do: `https://devopsmcp.teamflect.com/todo/mcp`

Choose OAuth/automatic authentication. No Entra client IDs or secrets are entered in Codex or ChatGPT for this flow. For the Codex CLI:

```sh
codex mcp add teamflect-devops --url https://devopsmcp.teamflect.com/mcp
codex mcp add teamflect-todo --url https://devopsmcp.teamflect.com/todo/mcp
codex mcp login teamflect-devops
codex mcp login teamflect-todo
```

If a host asks for scopes explicitly, use `devops.access offline_access` or `todo.access offline_access`, respectively. These are Worker scopes; do not request Graph tokens directly from the Worker token endpoint.

## Direct Entra mode and Node HTTP

The original direct-Entra/OBO mode remains available for existing integrations when `MCP_OAUTH_ISSUER` is unset. It validates incoming Entra tokens for the MCP API and obtains separate downstream tokens through OBO. It requires a pre-registered client and exposed API scopes. The Node HTTP transport currently supports this direct mode; the automatic single-app broker is the deployed Worker path and requires its KV binding.

Do not configure Codex or ChatGPT with that direct mode when you want automatic client onboarding. The broker replaces the earlier per-client Entra registration adapter.

## Verification

`npm run test:oauth` covers signed-token checks, automatic registration, consent, PKCE, browser-bound state, upstream identity validation, encrypted persistence across broker instances, refresh and revocation, per-user isolation and resource separation. Tests use synthetic Microsoft responses; live Entra consent, Conditional Access, real-host compatibility and production deployment must still be exercised. No live Microsoft tasks are modified by these tests.

References: [Cloudflare upstream sign-in](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/upstream-sign-in.md), [same-Worker authorization/resources](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/resource-servers.md#same-worker), [Microsoft authorization-code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow), and [OpenAI MCP OAuth requirements](https://developers.openai.com/plugins/build/auth).
