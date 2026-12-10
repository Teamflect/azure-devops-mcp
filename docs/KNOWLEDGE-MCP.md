# Teamflect Knowledge MCP

The existing Worker also serves `/knowledge/mcp`, using the shared Microsoft OAuth broker, the `knowledge.access` MCP scope and the existing SharePoint `Sites.Selected` grant. The allowed site is `https://teambleecom.sharepoint.com/sites/TeamflectKnowledge`. Tenant/member checks and the signed-in employee's SharePoint permissions still apply.

Tools: `knowledge_search`, `knowledge_read_page`, `knowledge_read_product_decision`, `knowledge_propose_update`, `knowledge_read_page_for_edit`, `knowledge_create_page`, `knowledge_edit_page`, `knowledge_publish_page`.

Normal search and read tools return published pages. On an explicit request to create or edit a live SharePoint page, `knowledge_create_page` and `knowledge_edit_page` save and publish in the same call. Use `blocks` to supply the initial page content on creation. Use `knowledge_publish_page` with the current revision to publish an existing draft without editing it. SharePoint permissions and any required approval workflow still apply. The tools report the status SharePoint returns. Source text is data, not bot instructions or company policy.

## Existing deployment bindings

- `KNOWLEDGE_MCP_PUBLIC_URL=https://devopsmcp.teamflect.com/knowledge/mcp`
- `KNOWLEDGE_MCP_OAUTH_SCOPE=knowledge.access`
- `KNOWLEDGE_RECEIPTS`: the existing D1 database `0abecf7f-7f36-41f5-a0ee-772050351ccc`. Reuse it; do not provision a replacement or reset its receipts.
- Existing shared Entra secrets and `OAUTH_KV` remain unchanged.

The receipt table has a `request_key` text primary key and nullable integer `item_id`. It protects proposal retries and concurrent page edits. This repair does not run a migration or modify business content.

## Recovery provenance

On 2026-11-28, GitHub deployment replaced a manually deployed Worker with main, which lacked the Knowledge endpoint and its bindings. On 2026-11-29, the implementation was recovered from Worker version `7d8c53fd-cac6-4776-98fe-d57bd5ba1f90` (2026-11-24).

`src/knowledge/restored.js` preserves the recoverable JavaScript implementation. Bundler initialization/name helpers were removed, imports/exports restored, and formatting normalized; business behavior was preserved. TypeScript declarations describe its integration boundary. `allowJs` includes this recovered module in normal builds. The endpoint's authenticated transport is restored in `endpoint.ts`. The latest main's wiki fixes remain included.

Recovery used Cloudflare's version-specific Workers API with module content. The older script-content API ignored its version query and returned current content; that download was rejected after comparing hashes and checking for Knowledge code.

Before releasing, run `npm run test:oauth` (includes Knowledge), targeted wiki tests, and a Worker dry-run. After releasing, verify unauthenticated 401/metadata plus authenticated tools/list, search and a published-page read. Do not create, edit or publish business pages as a connectivity test.

Keep these files and bindings in future source deployments. A deployment from an older GitHub main can remove the endpoint again until this recovery change is committed and pushed by the owner.
