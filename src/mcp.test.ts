import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import { mountMcp } from "./mcp";

describe("MCP transport", () => {
  const webOrigin = "https://hollo.example";

  it("publishes canonical resource discovery without credentials", async () => {
    const app = new Hono();
    const authenticate = vi.fn(async () => null);
    mountMcp(app, { webOrigin, authenticate });

    const metadata = await app.request(
      "/.well-known/oauth-protected-resource/mcp",
    );
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toEqual({
      resource: `${webOrigin}/mcp`,
      authorization_servers: [`${webOrigin}/oauth/mcp`],
      bearer_methods_supported: ["header"],
      scopes_supported: [
        "mcp:read",
        "mcp:bookmarks",
        "mcp:timelines",
        "mcp:followers",
        "mcp:direct",
        "mcp:direct-thread",
      ],
    });
    expect(authenticate).not.toHaveBeenCalled();

    const response = await app.request("/mcp", { method: "POST" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="${webOrigin}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const rejected = await app.request("/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer  rejected" },
    });
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="${webOrigin}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`,
    );
  });

  it("rejects a foreign Origin before authenticating", async () => {
    const app = new Hono();
    const authenticate = vi.fn(async () => null);
    mountMcp(app, { webOrigin, authenticate });
    const response = await app.request("/mcp", {
      method: "POST",
      headers: { Origin: "https://foreign.example" },
    });
    expect(response.status).toBe(403);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("validates current request metadata after authentication", async () => {
    const app = new Hono();
    mountMcp(app, {
      webOrigin,
      authenticate: async () => ({
        token: "test",
        clientId: "test",
        scopes: [],
      }),
    });
    const headers = {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "server/discover",
    };
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });
    expect(
      (await app.request("/mcp", { method: "POST", headers, body })).status,
    ).toBe(200);
    expect(
      (
        await app.request("/mcp", {
          method: "POST",
          headers: { ...headers, "Mcp-Method": "tools/list" },
          body,
        })
      ).status,
    ).toBe(400);
  });

  it("accepts the 2025-11-25 Streamable HTTP handshake", async () => {
    const app = new Hono();
    mountMcp(app, {
      authenticate: async () => ({
        token: "test",
        clientId: "test",
        scopes: [],
      }),
    });
    const response = await app.request("/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          clientInfo: { name: "test", version: "1" },
          capabilities: {},
        },
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")?.split(/,\s*/)).toContain(
      "no-store",
    );
    expect(await response.text()).toContain('"protocolVersion":"2025-11-25"');
  });
});
