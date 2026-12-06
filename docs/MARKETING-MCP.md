# Marketing Insights MCP

The Worker can serve Teamflect's first-party web analytics at `https://devopsmcp.teamflect.com/marketing/mcp`. The existing OAuth broker signs in Teamflect home-tenant work accounts with Microsoft and denies external guest identities. Marketing uses its own resource and `marketing.access` scope, with Microsoft permissions limited to `openid profile offline_access`.

The MCP calls the `MarketingReports` entrypoint on the `teamflect-insights` Worker through a same-account Cloudflare service binding. The Insights Worker uses its existing collector database and the MCP receives aggregate counts by fixed channel, page group and event name. The dashboard's browser authentication and routes are independent of this binding. [Service binding documentation](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/).

## Tools

| Tool                    | Result                                                                                                                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `marketing_get_traffic` | Trusted sessions by UTC day, acquisition channel and landing page group. Also includes demo-booking sessions by event day, deduplicated across booking events within each UTC day. |
| `marketing_get_pages`   | Page views, entries and exits by the existing Insights page groups.                                                                                                                |
| `marketing_get_events`  | Event counts and sums of daily session counts by known event name. This includes standard website events, call-to-action events and the default key-event names.                   |

Pass `from` and `to` as inclusive UTC dates in `YYYY-MM-DD` format. A request can cover up to 31 dates between 89 days ago and yesterday. Each report uses its own completion marker, so coverage may differ even for the same date range. `coveredDays`, `missingDays` and `complete` describe coverage. The collector may finish yesterday's rollup after the start of the next UTC day. An empty report with missing days carries no measurement for those days.

Session counts in the event report sum daily counts, so sessions spanning midnight can count on both days. Multiple event names can describe the same action. Use the traffic report's `bookedDemoSessions` for session-deduplicated booking counts. The dashboard's default App sign-up group includes clicks that open the app. The event report returns those clicks and `MicrosoftAppSignup` as distinct event names.

## Enable and verify

1. Release the `marketing-insights` Worker through its normal owner-approved workflow so `teamflect-insights` exports `MarketingReports`. Both Workers must be in the same Cloudflare account.
2. Set `MARKETING_MCP_PUBLIC_URL` and uncomment the `MARKETING_INSIGHTS` service binding in `wrangler.toml`. The default scope is `marketing.access`. Deploy the MCP Worker. It uses the existing OAuth broker and requires no additional upstream credentials.
3. Connect the Marketing Insights MCP URL with a Teamflect work account. Request a completed week from each tool and compare coverage and totals to the corresponding collector rollups. Check `rowsRead` for a representative range before broader use.

The MCP Worker fails closed if the OAuth broker or service binding is absent. The protected-resource discovery path is `/.well-known/oauth-protected-resource/marketing/mcp`.

Run `npm test` in this repository for OAuth, discovery and MCP tool coverage. In `marketing-insights`, run the Worker build and `node --test presentation/worker/test/marketing-reports.test.mjs` with the documented collector test dependencies to exercise the private binding with local D1 fixtures.
