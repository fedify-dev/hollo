import {
  createMcpHandler,
  McpServer,
  type AuthInfo,
} from "@modelcontextprotocol/server";
import { Hono } from "hono";

import metadata from "../package.json" with { type: "json" };
import {
  mcpIssuerPath,
  mcpResourceMetadataPath,
  mcpResourcePath,
} from "./mcp-paths";

export interface McpOptions {
  readonly webOrigin?: string;
  authenticate(request: Request, resource: URL): Promise<AuthInfo | null>;
}

export function mountMcp(app: Hono, options: McpOptions): void {
  const handler = createMcpHandler(
    () =>
      new McpServer(
        { name: "Hollo", version: metadata.version },
        { supportedProtocolVersions: ["2026-07-28", "2025-11-25"] },
      ),
    { legacy: "stateless" },
  );

  const origin = (request: Request) =>
    options.webOrigin ?? new URL(request.url).origin;

  app.get(mcpResourceMetadataPath, (c) => {
    const base = origin(c.req.raw);
    return c.json({
      resource: new URL(mcpResourcePath, base).href,
      authorization_servers: [new URL(mcpIssuerPath, base).href],
      bearer_methods_supported: ["header"],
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
    const authInfo = await options.authenticate(
      request,
      new URL(mcpResourcePath, base),
    );
    if (authInfo == null) {
      const metadata = new URL(mcpResourceMetadataPath, base).href;
      c.header("WWW-Authenticate", `Bearer resource_metadata="${metadata}"`);
      return c.text("Unauthorized", 401);
    }
    const response = await handler.fetch(request, { authInfo });
    response.headers.append("Cache-Control", "no-store");
    return response;
  });
}
