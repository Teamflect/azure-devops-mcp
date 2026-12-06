// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

type Report = "traffic" | "pages" | "events";
export interface MarketingInsights {
  getReport(report: Report, from: string, to: string): Promise<object>;
}

const dayMs = 86_400_000;
const dates = z
  .object({
    from: z.string().date().describe("First UTC date, inclusive, as YYYY-MM-DD."),
    to: z.string().date().describe("Last UTC date, inclusive, as YYYY-MM-DD."),
  })
  .strict();
const reports = [
  ["traffic", "Get daily trusted sessions and demo-booking sessions, plus acquisition channels and landing page groups for Teamflect."],
  ["pages", "Get page views, entries and exits by Teamflect page group."],
  ["events", "Get counts and daily session counts for Teamflect's default key event names and basic web events."],
] as const;
const result = (value: object) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

export function createMarketingServer(insights: MarketingInsights): McpServer {
  const server = new McpServer(
    { name: "Teamflect Marketing Insights", version: "0.1.0" },
    {
      instructions:
        "Read Teamflect's first-party web analytics for up to 31 inclusive UTC dates at a time, between 89 days ago and yesterday. Reports use completed nightly rollups. Mention missingDays when present and base comparisons on the dates each report covers. For key events, several names can describe the same action. Use bookedDemoSessions in the traffic report for session-deduplicated bookings per UTC day.",
    }
  );
  for (const [report, description] of reports) {
    server.registerTool(
      `marketing_get_${report}`,
      { description, inputSchema: dates, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
      async ({ from, to }) => {
        const today = Math.floor(Date.now() / dayMs) * dayMs;
        const start = Date.parse(from);
        const end = Date.parse(to);
        if (start > end || end - start >= 31 * dayMs || start < today - 89 * dayMs || end >= today) {
          return { ...result({ error: "Use up to 31 inclusive UTC dates between 89 days ago and yesterday." }), isError: true };
        }
        try {
          return result(await insights.getReport(report, from, to));
        } catch {
          return { ...result({ error: "Marketing Insights could not read this report. Try again or request a shorter date range." }), isError: true };
        }
      }
    );
  }
  return server;
}
