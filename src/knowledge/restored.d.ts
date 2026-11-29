// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
export declare const site: string;
export declare const sharePointScope: string;
export interface KnowledgePage {
  id: string;
  title: string;
  url: string;
  body: string;
  headings: string[];
  links: { label: string; url: string }[];
  cards: { label: string; url: string }[];
}
export declare class KnowledgeClient {
  constructor(getToken: () => Promise<string>, fetchSharePoint?: typeof fetch);
  page(input: string): Promise<KnowledgePage>;
  pages(): Promise<KnowledgePage[]>;
}
export declare function createKnowledgeServer(client: KnowledgeClient, db: unknown, subject: string): McpServer;
