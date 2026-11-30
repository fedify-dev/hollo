import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";

import { cleanDatabase } from "../../tests/helpers";
import { createAccount } from "../../tests/helpers/oauth";
import { getLoginCookie } from "../../tests/helpers/web";
import { db } from "../db";
import { mountMcp } from "../mcp";
import { authenticateManualMcpToken } from "../mcp-credentials";
import { mcpManualTokens } from "../schema";
import page from "./mcp-settings";

const app = new Hono().route("/settings/mcp", page);
const resource = new URL("https://hollo.test/mcp");

describe("MCP settings", () => {
  beforeEach(cleanDatabase);

  it("requires login", async () => {
    const response = await app.request("/settings/mcp");
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login\?next=/);
    const responsePost = await app.request("/settings/mcp/tokens", {
      method: "POST",
      headers: { "Sec-Fetch-Site": "same-origin" },
      body: new URLSearchParams(),
    });
    expect(responsePost.status).toBe(302);
  });

  it("retains validated form fields when a thread prerequisite is missing", async () => {
    await createAccount();
    const owner = await createAccount({ username: "second" });
    const headers = {
      Cookie: await getLoginCookie(),
      "Sec-Fetch-Site": "same-origin",
    };
    const submit = (scopes: string[], lifetimeDays = "17") => {
      const body = new URLSearchParams({
        account: owner.id.toUpperCase(),
        name: "Threads",
        lifetimeDays,
      });
      for (const scope of scopes) body.append("scopes", scope);
      return app.request("/settings/mcp/tokens", {
        method: "POST",
        headers,
        body,
      });
    };
    for (const scopes of [[], ["mcp:read"], ["mcp:bookmarks", "mcp:direct"]]) {
      const result = await submit([...scopes, "mcp:direct-thread"]);
      expect(result.status).toBe(400);
      const markup = await result.text();
      expect(markup).toContain(`value="${owner.id}" selected`);
      expect(markup).toContain('value="Threads"');
      expect(markup).toContain('value="17"');
      expect(markup).toContain('id="mcp-direct-thread-help" role="alert"');
      const scopeInputs = (markup.match(/<input\b[^>]*>/g) ?? []).filter(
        (tag) => tag.includes('name="scopes"'),
      );
      const checked = scopeInputs
        .filter((tag) => /\schecked(?:[=\s/>])/.test(tag))
        .map((tag) => tag.match(/\bvalue="([^"]+)"/)?.[1]);
      expect(checked.sort()).toEqual([...scopes, "mcp:direct-thread"].sort());
      const input = scopeInputs.find((tag) =>
        tag.includes('value="mcp:direct-thread"'),
      );
      expect(input).toContain('aria-describedby="mcp-direct-thread-help"');
    }
    const invalid = await submit(["mcp:direct-thread"], "0");
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain("Token not issued");
    expect(await db.select().from(mcpManualTokens)).toEqual([]);

    const valid = await submit(["mcp:read", "mcp:direct", "mcp:direct-thread"]);
    expect(valid.status).toBe(200);
    expect(await db.select().from(mcpManualTokens)).toMatchObject([
      {
        accountOwnerId: owner.id,
        name: "Threads",
        scopes: ["mcp:read", "mcp:direct", "mcp:direct-thread"],
      },
    ]);
  });

  it("protects issuance, displays the secret once, and revokes the token", async () => {
    const { id } = await createAccount();
    const cookie = await getLoginCookie();
    const body = new URLSearchParams({
      account: id,
      name: "MCP test client",
      lifetimeDays: "30",
      scopes: "mcp:read",
    });
    const rejected = await app.request("/settings/mcp/tokens", {
      method: "POST",
      headers: { Cookie: cookie, "Sec-Fetch-Site": "cross-site" },
      body,
    });
    expect(rejected.status).toBe(403);

    const headers = { Cookie: cookie, "Sec-Fetch-Site": "same-origin" };
    const invalid = await app.request("/settings/mcp/tokens", {
      method: "POST",
      headers,
      body: new URLSearchParams({
        ...Object.fromEntries(body),
        lifetimeDays: "0",
      }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).not.toContain("hollo_mcp_");
    const issued = await app.request("/settings/mcp/tokens", {
      method: "POST",
      headers,
      body,
    });
    expect(issued.status).toBe(200);
    expect(issued.headers.get("Cache-Control")).toBe("no-store");
    const secret = (await issued.text()).match(
      /hollo_mcp_[A-Za-z0-9_-]{43}/,
    )?.[0];
    expect(secret).toBeDefined();
    const request = new Request(resource, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    const auth = await authenticateManualMcpToken(request, resource);
    expect(auth?.scopes).toEqual(["mcp:read"]);
    const transport = new Hono();
    mountMcp(transport, {
      webOrigin: resource.origin,
      authenticate: authenticateManualMcpToken,
    });
    const initialize = () =>
      transport.request("/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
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
    const connected = await initialize();
    expect(connected.status).toBe(200);
    await connected.text();

    const listing = await app.request("/settings/mcp", { headers });
    const html = await listing.text();
    expect(html).toContain("MCP test client");
    expect(html).not.toContain("hollo_mcp_");

    const revoke = (account: string, fetchSite = "same-origin") =>
      app.request(`/settings/mcp/tokens/${auth?.clientId}/revoke`, {
        method: "POST",
        headers: { ...headers, "Sec-Fetch-Site": fetchSite },
        body: new URLSearchParams({ account }),
      });
    expect((await revoke(id, "cross-site")).status).toBe(403);
    const other = await createAccount({ username: "other" });
    expect((await revoke(other.id)).status).toBe(303);
    expect(await authenticateManualMcpToken(request, resource)).not.toBeNull();

    const revoked = await revoke(id);
    expect(revoked.status).toBe(303);
    expect(await authenticateManualMcpToken(request, resource)).toBeNull();
    expect((await initialize()).status).toBe(401);
  });
});
