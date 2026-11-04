# Canny MCP endpoint

The existing Cloudflare Worker can serve Canny at `https://devopsmcp.teamflect.com/canny/mcp` alongside Azure DevOps (`/mcp`) and Microsoft To Do (`/todo/mcp`). Canny is enabled only when `CANNY_MCP_PUBLIC_URL` is configured. This implementation uses Canny's public API and does not connect to Canny's paid hosted MCP service.

## Authentication and access

Reuse the existing single-tenant Entra application, OAuth broker, `OAUTH_KV` binding and `/oauth/callback` redirect. Canny requests only `openid profile offline_access`; it needs no Azure DevOps or Graph API permission. Microsoft verifies the user's identity, and the Worker issues a resource-bound MCP token with scope `canny.access`. Identity refresh tokens and the verified organization-membership decision stay encrypted in the OAuth grant; ID tokens and Microsoft access tokens are not saved in the Canny grant or returned to the client. Refresh verifies the same Microsoft tenant, user and organization membership again.

Canny API requests use **one shared workspace API key** stored in the Worker secret `CANNY_API_KEY`. Microsoft sign-in does not grant or enforce that user's Canny role. Every Teamflect work account can read the workspace data available to the API key, including private boards, internal comments, customer details and draft changelog entries. There is no per-board or per-user Canny role mapping in this version.

All home-tenant work accounts in the configured Teamflect Entra tenant (`ADO_TENANT_ID`) are allowed automatically, with no individual user allowlist. The [shared OAuth guardrail](./REMOTE-OAUTH.md#shared-internal-account-guardrail) applies this policy to Azure DevOps, To Do and Canny. The broker validates the signed tenant, issuer, application, user and nonce, then checks that the identity provider is the home tenant. External guest identities and identities with an optional `acct` claim marking them as guests are denied. If `idp` is omitted, Microsoft documents that `iss` identifies the provider. Email, UPN and `preferred_username` text are not used for authorization, so employee aliases need no special configuration and a guest claiming an `@teamflect.com` email cannot gain access. The handler requires the broker's verified organization-membership marker before tool discovery or execution. Legacy grants without the marker need to refresh or reconnect.

## Configure the Worker

The following non-secret values under `[vars]` in `wrangler.toml` enable Canny:

```toml
CANNY_MCP_PUBLIC_URL = "https://devopsmcp.teamflect.com/canny/mcp"
CANNY_MCP_OAUTH_SCOPE = "canny.access"
CANNY_MCP_ENABLE_WRITES = "false"
```

The public URL must use a distinct path on `MCP_OAUTH_ISSUER`. The existing broker settings (`ADO_AUTH_TYPE=oauth`, `ADO_TENANT_ID`, `ADO_CLIENT_ID`, `ADO_CLIENT_SECRET`, `MCP_OAUTH_ISSUER`, `OAUTH_KV`) remain required; see [OAuth setup](./REMOTE-OAUTH.md). Canny requests do not require an Azure DevOps organization. This endpoint is mounted by `dist/worker.js`; the Node HTTP and stdio entry points do not expose Canny.

Find the Canny workspace API key in Canny's company settings, and store it as a secret:

```sh
wrangler secret put CANNY_API_KEY
```

Do not put the key in TOML, source files, MCP arguments or OAuth client configuration. Setting the secret updates the live Worker's secrets; it does not deploy these source changes. Build and deploy through your normal Worker release workflow after reviewing the complete working tree.

`CANNY_MCP_ENABLE_WRITES` defaults to false. Set it to the exact string `"true"` to expose the six write tools to every allowed user. There is no separate writer allowlist in this version. Optional `CANNY_MCP_ALLOWED_ORIGINS` accepts comma-separated browser origins; the endpoint's own origin is always allowed. Origins do not replace OAuth authorization.

## Tools

| Read tools (default)                       | Purpose                                                                            |
| ------------------------------------------ | ---------------------------------------------------------------------------------- |
| `canny_list_boards`, `canny_get_board`     | Resolve boards and their exact IDs                                                 |
| `canny_list_posts`, `canny_get_post`       | Search feedback, inspect descriptions, statuses, tags and scores                   |
| `canny_list_comments`                      | Read portal comments and their visibility metadata                                 |
| `canny_list_votes`                         | Inspect votes and voter details                                                    |
| `canny_list_tags`, `canny_list_categories` | Resolve board tags and categories                                                  |
| `canny_list_users`, `canny_get_user`       | Resolve customer or author identities; user lookup requires exactly one identifier |
| `canny_list_companies`                     | Search companies and retrieve customer context                                     |
| `canny_list_changelog`                     | Read published entries, drafts and scheduled entries                               |

| Optional write tool                           | Behavior                                                                                         |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `canny_create_post`                           | Requires explicit author, board, title and details                                               |
| `canny_update_post`                           | Updates only title/details supplied; empty details clear the description                         |
| `canny_change_post_status`                    | Requires an explicit Canny admin ID; voter notifications default to false                        |
| `canny_create_comment`                        | Requires an explicit author and internal/public visibility; voter notifications default to false |
| `canny_add_post_tag`, `canny_remove_post_tag` | Add or remove an existing tag by exact ID                                                        |

This first version does not expose deletes, merges, user/company writes, changelog publication, webhooks, or Ideas/Insights APIs. It does not automatically create Azure DevOps links. Canny plan restrictions still apply.

## Pagination and failures

Collections default to 25 items, capped at 100 per call. Posts, tags, categories and changelog return Canny's `hasMore`; increase `skip` by the requested `limit` until false. Changelog `skip` is capped at 1000 by Canny. Users, votes, comments and companies return `hasNextPage` and an opaque `cursor`; retain filters when requesting the next page. Boards are returned in one response. Results preserve Canny's response structure.

Each tool makes one request to a fixed `https://canny.io/api/...` endpoint with a 15-second timeout. Redirects are rejected so credentials cannot be forwarded to another origin. Calls are not automatically retried. Rate-limit failures include the HTTP status and numeric `retryAfter` when Canny provides it. After an ambiguous write failure, read the current state before trying again. Upstream error bodies are not exposed or logged.

## Connect and verify

After deployment, add `https://devopsmcp.teamflect.com/canny/mcp` as a separate OAuth MCP connection. Client registration uses the existing broker automatically. The protected-resource metadata URL is `https://devopsmcp.teamflect.com/.well-known/oauth-protected-resource/canny/mcp`; its scope is `canny.access`. Existing `/mcp` and `/todo/mcp` tokens cannot authorize Canny calls, and Canny tokens cannot authorize those endpoints.

Start by listing boards and retrieving an existing post. Keep writes disabled until the workspace key, user access and read results are verified. No Canny credentials or live account were used during implementation, so actual API entitlement, live Microsoft consent and host connection remain to be tested.

Run `npm run test:canny` for API, tool and HTTP tests. Run `npm test` for the complete OAuth, endpoint and Azure DevOps suite, including Canny broker sign-in, refresh, organization access and resource separation. Tests use synthetic identities and mocked upstream APIs; they do not modify real feedback.

Sources: [Canny API reference](https://developers.canny.io/api-reference), [API availability across plans](https://help.canny.io/en/articles/10479191-does-canny-have-an-open-api), [Microsoft identity scopes](https://learn.microsoft.com/en-us/entra/identity-platform/scopes-oidc), [Microsoft ID-token claims](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference).
