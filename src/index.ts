#!/usr/bin/env node

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getBearerHandler, getPersonalAccessTokenHandler, WebApi } from "azure-devops-node-api";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { getRequestListener } from "@hono/node-server";

import { createAuthenticator } from "./auth.js";
import { logger } from "./logger.js";
import { getOrgTenant } from "./org-tenants.js";
//import { configurePrompts } from "./prompts.js";
import { configureAllTools } from "./tools.js";
import { UserAgentComposer } from "./useragent.js";
import { packageVersion } from "./version.js";
import { DomainsManager } from "./shared/domains.js";
import { createPatAuthInfo, getPatTokenFromUrl, resolveAuthScheme, resolvePatToken } from "./shared/ado-auth.js";
import type { ConnectionProvider, McpRequestExtra, TokenProvider } from "./shared/mcp-context.js";
import { RemoteOAuth } from "./shared/remote-oauth.js";
import { createTodoEndpoint } from "./todo/endpoint.js";

function isGitHubCodespaceEnv(): boolean {
  return process.env.CODESPACES === "true" && !!process.env.CODESPACE_NAME;
}

const defaultAuthenticationType = isGitHubCodespaceEnv() ? "azcli" : "interactive";

const envAllowedOrigins = process.env.ALLOWED_ORIGINS?.split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const envAllowedHosts = process.env.ALLOWED_HOSTS?.split(",")
  .map((host) => host.trim())
  .filter(Boolean);
const envPortValue = process.env.PORT ? Number.parseInt(process.env.PORT, 10) : undefined;
const defaultHttpPort = envPortValue !== undefined && Number.isFinite(envPortValue) ? envPortValue : 3000;

// Parse command line arguments using yargs
const argv = yargs(hideBin(process.argv))
  .scriptName("mcp-server-azuredevops")
  .usage("Usage: $0 <organization> [options]")
  .version(packageVersion)
  .command("$0 <organization> [options]", "Azure DevOps MCP Server", (yargs) => {
    yargs.positional("organization", {
      describe: "Azure DevOps organization name",
      type: "string",
      demandOption: true,
    });
  })
  .option("domains", {
    alias: "d",
    describe: "Domain(s) to enable: 'all' for everything, or specific domains like 'repositories builds work'. Defaults to 'all'.",
    type: "string",
    array: true,
    default: "all",
  })
  .option("authentication", {
    alias: "a",
    describe: "Type of authentication to use",
    type: "string",
    choices: ["interactive", "azcli", "env", "envvar", "pat", "clientsecret", "oauth"],
    default: defaultAuthenticationType,
  })
  .option("tenant", {
    alias: "t",
    describe: "Azure tenant ID (optional; used by interactive/azcli and as fallback for clientsecret auth)",
    type: "string",
  })
  .option("transport", {
    describe: "Transport type to use",
    type: "string",
    choices: ["stdio", "http"],
    default: "stdio",
  })
  .option("http-port", {
    describe: "Port to bind when using HTTP transport",
    type: "number",
    default: defaultHttpPort,
  })
  .option("http-host", {
    describe: "Host interface to bind when using HTTP transport",
    type: "string",
    default: "0.0.0.0",
  })
  .option("http-path", {
    describe: "Path to serve Streamable HTTP requests on",
    type: "string",
    default: "/mcp",
  })
  .option("http-stateless", {
    describe: "Disable session management for Streamable HTTP",
    type: "boolean",
    default: false,
  })
  .option("http-enable-json-response", {
    describe: "Enable JSON (non-SSE) responses for Streamable HTTP",
    type: "boolean",
    default: false,
  })
  .option("http-allowed-origins", {
    describe: "Allowed Origin header values for DNS rebinding protection",
    type: "string",
    array: true,
    default: envAllowedOrigins ?? [],
  })
  .option("http-allowed-hosts", {
    describe: "Allowed Host header values for DNS rebinding protection",
    type: "string",
    array: true,
    default: envAllowedHosts ?? [],
  })
  .option("http-enable-dns-rebinding-protection", {
    describe: "Enable DNS rebinding protection for Streamable HTTP",
    type: "boolean",
    default: false,
  })
  .help()
  .parseSync();

export const orgName = argv.organization as string;
const orgUrl = "https://dev.azure.com/" + orgName;

const domainsManager = new DomainsManager(argv.domains);
export const enabledDomains = domainsManager.getEnabledDomains();

function getAzureDevOpsClient(getAzureDevOpsToken: TokenProvider, userAgentComposer: UserAgentComposer, authScheme: "bearer" | "pat"): ConnectionProvider {
  return async (extra?: McpRequestExtra) => {
    const accessToken = await getAzureDevOpsToken(extra);
    const authHandler = authScheme === "pat" ? getPersonalAccessTokenHandler(accessToken) : getBearerHandler(accessToken);
    const connection = new WebApi(orgUrl, authHandler, undefined, {
      productName: "AzureDevOps.MCP",
      productVersion: packageVersion,
      userAgent: userAgentComposer.userAgent,
    });
    return connection;
  };
}

async function main() {
  logger.info("Starting Azure DevOps MCP Server", {
    organization: orgName,
    organizationUrl: orgUrl,
    authentication: argv.authentication,
    tenant: argv.tenant,
    domains: argv.domains,
    enabledDomains: Array.from(enabledDomains),
    version: packageVersion,
    isCodespace: isGitHubCodespaceEnv(),
  });

  if (argv.authentication === "oauth" && argv.transport !== "http") {
    throw new Error("OAuth authentication requires --transport http. Use interactive authentication for local stdio sign-in.");
  }
  const oauth =
    argv.authentication === "oauth"
      ? new RemoteOAuth({
          tenantId: process.env.ADO_TENANT_ID ?? argv.tenant,
          clientId: process.env.ADO_CLIENT_ID,
          clientSecret: process.env.ADO_CLIENT_SECRET,
          resourceUrl: process.env.MCP_PUBLIC_URL,
          scope: process.env.MCP_OAUTH_SCOPE,
        })
      : undefined;
  if (oauth && oauth.resource.pathname !== argv.httpPath) {
    throw new Error("MCP_PUBLIC_URL must include the same path as --http-path.");
  }
  const tenantId = oauth ? undefined : ((await getOrgTenant(orgName)) ?? argv.tenant);
  const authenticator = oauth ? undefined : createAuthenticator(argv.authentication, tenantId);
  const authScheme = resolveAuthScheme(argv.authentication);

  // removing prompts untill further notice
  // configurePrompts(server);

  const tokenProvider: TokenProvider = async (extra?: McpRequestExtra) => {
    if (oauth) return oauth.getAzureDevOpsToken(extra?.authInfo);
    const requestToken = extra?.authInfo?.token;
    if (argv.authentication === "pat") {
      const token = resolvePatToken(requestToken, process.env["ADO_MCP_AUTH_TOKEN"], process.env["ADO_PAT"]);
      if (token) {
        return token;
      }
      throw new Error("Missing MCP Bearer token and ADO_MCP_AUTH_TOKEN/ADO_PAT env vars for PAT authentication.");
    }
    if (requestToken) {
      return requestToken;
    }
    if (argv.authentication === "envvar") {
      const token = resolvePatToken(process.env["ADO_MCP_AUTH_TOKEN"], process.env["ADO_PAT"]);
      if (token) {
        return token;
      }
      throw new Error("Missing ADO_MCP_AUTH_TOKEN/ADO_PAT env vars for envvar authentication.");
    }
    if (!authenticator) throw new Error("No authenticator is configured.");
    return authenticator();
  };

  const createMcpServer = () => {
    const server = new McpServer({
      name: "Azure DevOps MCP Server",
      version: packageVersion,
      icons: [{ src: "https://cdn.vsassets.io/content/icons/favicon.ico" }],
    });
    const userAgentComposer = new UserAgentComposer(packageVersion);
    server.server.oninitialized = () => {
      userAgentComposer.appendMcpClientInfo(server.server.getClientVersion());
    };
    const connectionProvider = getAzureDevOpsClient(tokenProvider, userAgentComposer, authScheme);
    configureAllTools(server, tokenProvider, connectionProvider, () => userAgentComposer.userAgent, enabledDomains, authScheme);
    return server;
  };

  if (argv.transport === "http") {
    const todo = createTodoEndpoint(
      {
        TODO_ENTRA_TENANT_ID: process.env.TODO_ENTRA_TENANT_ID,
        TODO_ENTRA_CLIENT_ID: process.env.TODO_ENTRA_CLIENT_ID,
        TODO_ENTRA_CLIENT_SECRET: process.env.TODO_ENTRA_CLIENT_SECRET,
        TODO_MCP_PUBLIC_URL: process.env.TODO_MCP_PUBLIC_URL,
        TODO_MCP_OAUTH_SCOPE: process.env.TODO_MCP_OAUTH_SCOPE,
        TODO_MCP_ALLOWED_ORIGINS: process.env.TODO_MCP_ALLOWED_ORIGINS,
      },
      argv.httpPath
    );
    const todoListener = todo ? getRequestListener((request) => todo.handle(request), { overrideGlobalObjects: false }) : undefined;
    const allowedOrigins = argv.httpAllowedOrigins.length > 0 ? argv.httpAllowedOrigins : undefined;
    const allowedHosts = argv.httpAllowedHosts.length > 0 ? argv.httpAllowedHosts : undefined;
    const enableDnsRebindingProtection = argv.httpEnableDnsRebindingProtection || !!allowedOrigins || !!allowedHosts;
    const transportOptions = {
      sessionIdGenerator: argv.httpStateless ? undefined : () => randomUUID(),
      enableJsonResponse: argv.httpEnableJsonResponse,
      allowedHosts,
      allowedOrigins,
      enableDnsRebindingProtection,
    };
    const sharedServer = oauth ? undefined : createMcpServer();
    const transport = oauth ? undefined : new StreamableHTTPServerTransport(transportOptions);
    if (sharedServer && transport) await sharedServer.connect(transport);

    const serverInstance = createServer(async (req, res) => {
      try {
        const url = req.url ? new URL(req.url, `http://${req.headers.host ?? "localhost"}`) : null;
        if (url && todo?.matches(url.pathname) && todoListener) {
          await todoListener(req, res);
          return;
        }
        const metadata = url && oauth?.metadata(url.pathname, req.method ?? "GET");
        if (metadata) {
          res.writeHead(metadata.status, Object.fromEntries(metadata.headers));
          res.end(await metadata.text());
          return;
        }
        if (!url || url.pathname !== argv.httpPath) {
          res.writeHead(404).end("Not Found");
          return;
        }

        if (oauth) {
          const result = await oauth.authenticate(req.headers.authorization);
          if (result.response) {
            res.writeHead(result.response.status, Object.fromEntries(result.response.headers));
            res.end(await result.response.text());
            return;
          }
          // A fresh stateless server prevents sessions and notification streams crossing users.
          if (req.method !== "POST") {
            res.writeHead(405, { Allow: "POST" }).end("Method Not Allowed");
            return;
          }
          (req as typeof req & { auth?: AuthInfo }).auth = result.authInfo;
          const requestServer = createMcpServer();
          const requestTransport = new StreamableHTTPServerTransport({ ...transportOptions, sessionIdGenerator: undefined, enableJsonResponse: true });
          try {
            await requestServer.connect(requestTransport);
            await requestTransport.handleRequest(req, res);
          } finally {
            await requestServer.close();
          }
          return;
        }

        const queryPat = getPatTokenFromUrl(url);
        if (queryPat) {
          (req as typeof req & { auth?: AuthInfo }).auth = createPatAuthInfo(queryPat);
        }

        if (!transport) throw new Error("No HTTP transport is configured.");
        await transport.handleRequest(req, res);
      } catch (error) {
        logger.error("HTTP transport error", error);
        if (!res.headersSent) res.writeHead(500).end("Internal Server Error");
        else res.end();
      }
    });

    serverInstance.listen(argv.httpPort, argv.httpHost, () => {
      const address = serverInstance.address();
      logger.info("Streamable HTTP transport listening", {
        host: argv.httpHost,
        port: address && typeof address === "object" ? address.port : argv.httpPort,
        path: argv.httpPath,
        auth: argv.authentication,
      });
    });

    return;
  }

  const transport = new StdioServerTransport();
  const server = createMcpServer();
  await server.connect(transport);
}

main().catch((error) => {
  logger.error("Fatal error in main():", error);
  process.exit(1);
});
