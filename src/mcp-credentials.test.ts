import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";

import { cleanDatabase } from "../tests/helpers";
import {
  createAccount,
  createOAuthApplication,
  getAccessToken,
} from "../tests/helpers/oauth";
import { db } from "./db";
import {
  authenticateManualMcpToken,
  issueManualMcpToken,
  listManualMcpTokens,
  manualMcpTokenInput,
  revokeManualMcpToken,
} from "./mcp-credentials";
import { mcpScopeDependencyError } from "./mcp-permissions";
import { tokenRequired } from "./oauth/middleware";
import { mcpManualTokens } from "./schema";

const resource = new URL("https://hollo.test/mcp");
const credentials = (secret: string) => ({
  Authorization: `Bearer  ${secret}`,
});
const authenticate = (secret: string) =>
  authenticateManualMcpToken(
    new Request(resource, { headers: credentials(secret) }),
    resource,
  );

describe("Manual MCP credentials", () => {
  beforeEach(cleanDatabase);

  it("requires both prerequisites for the direct message thread scope", () => {
    expect(
      mcpScopeDependencyError(["mcp:read", "mcp:direct-thread"])?.kind,
    ).toBe("direct_thread_prerequisite");
    expect(
      mcpScopeDependencyError(["mcp:direct", "mcp:direct-thread"])?.kind,
    ).toBe("direct_thread_prerequisite");
    expect(
      mcpScopeDependencyError(["mcp:read", "mcp:direct", "mcp:direct-thread"]),
    ).toBeUndefined();
  });

  it("requires tool permissions compatible with protected scopes", () => {
    const parse = (scopes: string[]) =>
      manualMcpTokenInput.safeParse({ name: "Test", lifetimeDays: 1, scopes });
    expect(parse(["mcp:followers"]).success).toBe(false);
    expect(parse(["mcp:bookmarks", "mcp:direct"]).success).toBe(false);
    expect(parse(["mcp:bookmarks", "mcp:followers"]).success).toBe(true);
    expect(parse(["mcp:read", "mcp:direct"]).success).toBe(true);
  });

  it("rejects direct message thread issuance without both prerequisites", async () => {
    const { id } = await createAccount();
    await expect(
      issueManualMcpToken(id, {
        name: "Thread reader",
        lifetimeDays: 1,
        scopes: ["mcp:read", "mcp:direct-thread"],
      }),
    ).rejects.toThrow(
      "mcp:direct-thread requires both mcp:read and mcp:direct.",
    );
    expect(await listManualMcpTokens(id)).toEqual([]);
  });

  it("binds the token to its owner and exact scopes, without storing its secret", async () => {
    const { id: ownerId } = await createAccount();
    const { id, secret } = await issueManualMcpToken(ownerId, {
      name: "Test client",
      scopes: ["mcp:bookmarks", "mcp:bookmarks"],
      lifetimeDays: 2,
    });
    const [row] = await db
      .select()
      .from(mcpManualTokens)
      .where(eq(mcpManualTokens.id, id));
    expect(row.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(await authenticate(secret)).toMatchObject({
      clientId: id,
      extra: { accountOwnerId: ownerId },
      resource,
      scopes: ["mcp:bookmarks"],
    });
    const listed = await listManualMcpTokens(ownerId);
    expect(listed).toMatchObject([{ id, name: "Test client", revoked: null }]);
    expect(listed[0]).not.toHaveProperty("hash");
  });

  it("revokes only the owner's chosen token and rejects expired ones", async () => {
    const { id: ownerId } = await createAccount();
    const { id: otherId } = await createAccount({ username: "other" });
    const input = {
      name: "Test client",
      scopes: ["mcp:read"] as "mcp:read"[],
      lifetimeDays: 2,
    };
    const first = await issueManualMcpToken(ownerId, input);
    const second = await issueManualMcpToken(ownerId, input);
    await revokeManualMcpToken(otherId, first.id);
    expect(await authenticate(first.secret)).not.toBeNull();
    expect(await listManualMcpTokens(otherId)).toEqual([]);
    await revokeManualMcpToken(ownerId, first.id);
    expect(await authenticate(first.secret)).toBeNull();
    expect(await authenticate(second.secret)).not.toBeNull();

    await db
      .update(mcpManualTokens)
      .set({ expires: sql`CURRENT_TIMESTAMP - INTERVAL '1 second'` })
      .where(eq(mcpManualTokens.id, second.id));
    expect(await authenticate(second.secret)).toBeNull();
  });

  it("does not interchange MCP and Mastodon access tokens", async () => {
    const account = await createAccount();
    const application = await createOAuthApplication({ scopes: ["read"] });
    const mastodon = await getAccessToken(application, account);
    const mcp = await issueManualMcpToken(account.id, {
      name: "Test client",
      scopes: ["mcp:read"],
      lifetimeDays: 2,
    });
    const app = new Hono();
    app.get("/", tokenRequired, (c) => c.text("ok"));
    expect(await authenticate(mastodon.token)).toBeNull();
    expect(
      (await app.request("/", { headers: credentials(mcp.secret) })).status,
    ).toBe(401);
    expect(
      (await app.request("/", { headers: credentials(mastodon.token) })).status,
    ).toBe(200);
  });
});
