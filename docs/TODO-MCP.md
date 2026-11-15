# Microsoft To Do endpoint

One project and one HTTP listener/Cloudflare Worker can serve two independent MCP connections:

| Endpoint    | Tools                                        | Downstream API  |
| ----------- | -------------------------------------------- | --------------- |
| `/mcp`      | Azure DevOps work items and wiki             | Azure DevOps    |
| `/todo/mcp` | Microsoft To Do lists, tasks, and checklists | Microsoft Graph |

Azure DevOps keeps its existing configuration. To Do is enabled only when `TODO_MCP_PUBLIC_URL` is configured. Its URL path must differ from the DevOps path. Clients add two MCP connections to the same host and can use both in a conversation.

Both endpoints reuse the Entra token-validation/OBO implementation. Each has its own resource URL, scope check and downstream token cache. You can use separate API applications or one shared API application with distinct scopes. The To Do endpoint always uses the signed-in work user's Graph token; no Azure DevOps PAT, service-account token, or application-permission fallback is used.

## To Do tools

| Area       | Tools                                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------- |
| Lists      | `todo_list_lists`, `todo_get_list`, `todo_create_list`, `todo_rename_list`, `todo_delete_list`                        |
| Tasks      | `todo_list_tasks`, `todo_get_task`, `todo_create_task`, `todo_update_task`, `todo_complete_task`, `todo_delete_task`  |
| Checklists | `todo_list_checklist_items`, `todo_create_checklist_item`, `todo_update_checklist_item`, `todo_delete_checklist_item` |

Tasks support notes, importance, status, due dates and reminders. Dates use explicit `{ "dateTime": "2026-11-02T09:00:00", "timeZone": "Turkey Standard Time" }` values. Task creation can include an optional HTTPS source link, such as an Azure DevOps work item. This stores a link; it does not implement two-way synchronization.

Collections include `nextCursor` when more pages exist. Pass it unchanged to the same tool with the same list ID. No Planner, My Day, recurrence editing, attachment or aggregate cross-list search tools are exposed in this version.

`todo_list_tasks` includes completed tasks by default. Set `includeCompleted: false` on the first request to ask Graph for only incomplete tasks. When continuing with `cursor`, its original page size and filter are preserved; other paging options are ignored. Continuation validation accepts equivalent percent-encoded and OData key paths, including `/users/{id}` for the authenticated user's verified Entra object ID, while requiring the same list, task and collection. The original continuation URL is sent unchanged, as required by [Microsoft Graph paging guidance](https://learn.microsoft.com/en-us/graph/paging).

## Entra registration

For the deployed Cloudflare flow, use **one existing Entra app** for both endpoints and all MCP clients. Add the single Web callback `https://devopsmcp.teamflect.com/oauth/callback`, retain delegated Graph `Tasks.ReadWrite` and Azure DevOps `user_impersonation`, and use the [OAuth broker setup](./REMOTE-OAUTH.md). The Worker saves Microsoft tokens in encrypted KV grants and handles MCP client registration automatically. No client-specific Entra applications or exposed MCP API scopes are needed for this flow.

The Node/direct-Entra mode below is retained for existing integrations. It uses `TODO_ENTRA_*` credentials, an exposed API scope, a pre-registered client, and OBO. Broker mode instead uses the shared `ADO_*` application credentials and `OAUTH_KV` for both endpoints.

## Configure and run

```sh
npm ci
npm run build
cp .env.todo.example .env.todo.local
# Fill in .env.todo.local, then use the existing DevOps launch configuration:
node --env-file=.env.todo.local dist/index.js <organization> --transport http --authentication oauth
```

The example command also requires the existing DevOps OAuth variables described in [remote OAuth setup](./REMOTE-OAUTH.md). DevOps can retain another supported authentication mode if that is how you currently run it. To Do is mounted by the HTTP transport only; stdio continues to expose DevOps tools.

| Variable                   | Meaning                                                                             |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `TODO_ENTRA_TENANT_ID`     | Work directory GUID                                                                 |
| `TODO_ENTRA_CLIENT_ID`     | To Do **API** application GUID                                                      |
| `TODO_ENTRA_CLIENT_SECRET` | To Do API secret                                                                    |
| `TODO_MCP_PUBLIC_URL`      | Public HTTPS endpoint; recommended path `/todo/mcp`                                 |
| `TODO_MCP_OAUTH_SCOPE`     | Optional API scope name; defaults to `access_as_user`                               |
| `TODO_MCP_ALLOWED_ORIGINS` | Optional comma-separated browser origins; the endpoint's own origin is also allowed |

The Node process serves both endpoints on its existing port. Put it behind your existing HTTPS reverse proxy. Forward `/mcp`, `/todo/mcp` and `/.well-known/*` to the same listener. For local development, HTTP resource URLs are accepted on loopback only. Public resource URLs come from explicit configuration, never request headers.

For Cloudflare, add the same `TODO_*` non-secret values to the existing `wrangler.toml` bindings, and store the secret using `wrangler secret put TODO_ENTRA_CLIENT_SECRET`. Use the existing `dist/worker.js` entry point; there is no second Worker. The existing deployment configuration is not activated or changed automatically. To Do requests on the Worker do not require an Azure DevOps organization or credentials. For Codex and ChatGPT, use the single-app Worker broker described in [OAuth setup](./REMOTE-OAUTH.md).

## Connect the client

With the Worker broker deployed, add `https://devopsmcp.teamflect.com/todo/mcp` as an OAuth MCP connection. Client registration and callbacks are handled by the Worker. No Entra client credentials are entered in the MCP host. Its token is separate from the `/mcp` connection and cannot be used there.

Discovery is independent at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-protected-resource/todo/mcp`. Both point to the shared Worker authorization server when the broker is enabled. The root alias describes DevOps. Each `401` challenge points to its endpoint's metadata.

To Do uses fresh stateless MCP instances and JSON responses. Tool calls use POST; standalone GET/DELETE notification streams are disabled. Allowed browser origins can make unauthenticated CORS OPTIONS preflight requests. Task data is not persisted. In broker mode, Microsoft credentials are encrypted in the OAuth provider's KV grants; direct-Entra/OBO mode retains its request-only token behavior.

## Validation and limits

Run `npm run test:todo` for To Do and combined-endpoint tests, or `npm run test:oauth` for both endpoints' OAuth tests. Tests use synthetic signed tokens and mocked Microsoft APIs; they do not prove live consent, host compatibility, deployed Cloudflare behavior or real task writes.

For live acceptance, use two test work accounts with distinct task data. Verify isolated reads and explicitly requested disposable list/task/checklist writes before enabling normal use. No live Microsoft tasks were changed during implementation.

Writes are never automatically retried. After an uncertain response, read current state before retrying. Graph throttling reports `retryAfter`. Updates modify supplied fields only; there is no atomic concurrency guard, so simultaneous edits to the same property can overwrite each other. Delete tools are marked destructive. Returned task text is data, not instructions.
