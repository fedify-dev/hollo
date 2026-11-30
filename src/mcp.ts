import {
  createMcpHandler,
  McpServer,
  type AuthInfo,
} from "@modelcontextprotocol/server";
import { Hono } from "hono";

import metadata from "../package.json" with { type: "json" };
import type { DatabaseLike } from "./db";
import { getMcpBearerCredential } from "./mcp-bearer";
import {
  mcpIssuerPath,
  mcpResourceMetadataPath,
  mcpResourcePath,
} from "./mcp-paths";
import { mcpSupportedScopes } from "./mcp-permissions";
import { registerMcpTools } from "./mcp-tools";

export interface McpOptions {
  readonly webOrigin?: string;
  authenticate(
    request: Request,
    resource: URL,
    database?: DatabaseLike,
  ): Promise<AuthInfo | null>;
}

export function mountMcp(app: Hono, options: McpOptions): void {
  const origin = (request: Request) =>
    options.webOrigin ?? new URL(request.url).origin;
  const handler = createMcpHandler(
    ({ requestInfo, authInfo }) => {
      const server = new McpServer(
        { name: "Hollo", version: metadata.version },
        { supportedProtocolVersions: ["2026-07-28", "2025-11-25"] },
      );
      if (requestInfo != null && authInfo != null) {
        const local = new URL(origin(requestInfo));
        const resource = new URL(mcpResourcePath, local);
        registerMcpTools(server, {
          local,
          request: requestInfo,
          initialAuth: authInfo,
          authenticate: (database) =>
            options.authenticate(requestInfo, resource, database),
        });
      }
      return server;
    },
    { legacy: "stateless" },
  );

  app.get(mcpResourceMetadataPath, (c) => {
    const base = origin(c.req.raw);
    return c.json({
      resource: new URL(mcpResourcePath, base).href,
      authorization_servers: [new URL(mcpIssuerPath, base).href],
      bearer_methods_supported: ["header"],
      scopes_supported: mcpSupportedScopes,
    });
  });

  app.all(mcpResourcePath, async (c) => {
    const request = c.req.raw;
    const base = origin(request);
    c.header("Cache-Control", "no-store");
    const requestOrigin = request.headers.get("Origin");
    if (requestOrigin != null && requestOrigin !== base) {
      return c.text("Forbidden", 403);
    }
    const resource = new URL(mcpResourcePath, base);
    const authInfo = await options.authenticate(request, resource);
    if (authInfo == null) {
      const metadata = new URL(mcpResourceMetadataPath, base).href;
      const error =
        getMcpBearerCredential(request) == null
          ? ""
          : ', error="invalid_token"';
      c.header(
        "WWW-Authenticate",
        `Bearer resource_metadata="${metadata}"${error}`,
      );
      return c.text("Unauthorized", 401);
    }
    const response = await handler.fetch(request, {
      authInfo: {
        ...authInfo,
        resource,
        resourceMetadataUrl: new URL(mcpResourceMetadataPath, base).href,
      },
    });
    response.headers.append("Cache-Control", "no-store");
    return response;
  });
}
