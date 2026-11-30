import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase } from "../../tests/helpers";
import { createAccount } from "../../tests/helpers/oauth";
import { getLoginCookie } from "../../tests/helpers/web";
import { db } from "../db";
import { mcpOAuthConnections } from "../schema";
import { uuidv7 } from "../uuid";
import pages from "./index";
import { mcpConnectionsPath } from "./mcp-connections";

vi.mock("../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../env")>()),
  MCP_ENABLED: false,
}));

const app = new Hono().route("/", pages);

describe("MCP connection settings", () => {
  beforeEach(cleanDatabase);

  it("requires login and CSRF protection for disconnection", async () => {
    expect((await app.request(mcpConnectionsPath)).status).toBe(302);
    await createAccount();
    const cookie = await getLoginCookie();
    const response = await app.request(
      `${mcpConnectionsPath}/${uuidv7()}/disconnect`,
      {
        method: "POST",
        headers: { Cookie: cookie, "Sec-Fetch-Site": "cross-site" },
        body: new URLSearchParams(),
      },
    );
    expect(response.status).toBe(403);
  });

  it("disconnects the selected account's connection even when MCP is off", async () => {
    const owner = await createAccount();
    const other = await createAccount({ username: "other" });
    const cookie = await getLoginCookie();
    const id = uuidv7();
    const clientId = "https://client.test/oauth/metadata.json";
    const approved = new Date();
    const expires = new Date(approved.getTime() + 60_000);
    await db.insert(mcpOAuthConnections).values({
      id,
      accountOwnerId: owner.id,
      clientId,
      clientName: "<Example client>",
      resource: "https://hollo.test/mcp",
      scopes: ["mcp:read"],
      idleDays: 30,
      approved,
      expires,
      absoluteExpires: expires,
    });

    const page = await app.request(mcpConnectionsPath, {
      headers: { Cookie: cookie },
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    const content = await page.text();
    expect(content).toContain("MCP is off.");
    expect(content).toContain("&lt;Example client&gt;");
    expect(content).toContain(`<code>${clientId}</code>`);
    expect(
      (await app.request("/settings/mcp", { headers: { Cookie: cookie } }))
        .status,
    ).toBe(404);
    expect(content).toContain(id.slice(-12));
    expect(content).not.toContain('role="status"');
    const disconnect = (account: string) =>
      app.request(`${mcpConnectionsPath}/${id}/disconnect`, {
        method: "POST",
        headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" },
        body: new URLSearchParams({ account }),
      });
    const mismatch = await disconnect(other.id);
    expect(mismatch.status).toBe(303);
    expect(mismatch.headers.get("Location")).toContain("disconnected=0");
    expect(await db.select().from(mcpOAuthConnections)).toHaveLength(1);
    const removed = await disconnect(owner.id);
    expect(removed.status).toBe(303);
    expect(removed.headers.get("Location")).toContain("disconnected=1");
    expect(await db.select().from(mcpOAuthConnections)).toHaveLength(0);
    const alreadyRemoved = await disconnect(owner.id);
    expect(alreadyRemoved.status).toBe(303);
    expect(alreadyRemoved.headers.get("Location")).toContain("disconnected=0");
    const empty = await app.request(removed.headers.get("Location")!, {
      headers: { Cookie: cookie },
    });
    const feedback = await empty.text();
    expect(feedback).toContain("No active OAuth connections.");
    expect(feedback).toContain('role="status"');
  });
});
