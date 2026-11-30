import { createHash } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase } from "../tests/helpers";
import { createAccount } from "../tests/helpers/oauth";
import { db, type Transaction } from "./db";
import { createMcpOAuth } from "./mcp-oauth";
import {
  authenticateMcpOAuthToken,
  exchangeMcpOAuthGrant,
  disconnectMcpOAuthConnection,
  issueMcpOAuthGrant,
  pruneMcpOAuthConnections,
  refreshMcpOAuthToken,
  revokeMcpOAuthToken,
} from "./mcp-oauth-credentials";
import {
  mcpOAuthConnections,
  mcpOAuthGrants,
  mcpOAuthRefreshTokens,
  mcpOAuthTokens,
} from "./schema";

const config = vi.hoisted(() => ({ accessTokenTtl: 120 }));

vi.mock("./env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env")>()),
  get MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS() {
    return config.accessTokenTtl;
  },
}));

const resource = new URL("https://hollo.test/mcp");
const verifier = "a".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const clientId = "test-client";
const redirectUri = "https://client.test/callback";

describe("MCP OAuth credential storage", () => {
  beforeEach(cleanDatabase);

  it("binds code redemption to the client, resource, callback and verifier", async () => {
    const { id: accountOwnerId } = await createAccount();
    const code = await issueMcpOAuthGrant({
      accountOwnerId,
      clientId,
      redirectUri,
      resource: resource.href,
      challenge,
      scopes: ["mcp:timelines"],
    });
    const input = {
      code,
      verifier,
      clientId,
      redirectUri,
      resource: resource.href,
    };
    for (const override of [
      { verifier: "b".repeat(43) },
      { clientId: "another-client" },
      { redirectUri: `${redirectUri}/another` },
      { resource: "https://hollo.test/api" },
    ]) {
      expect(await exchangeMcpOAuthGrant({ ...input, ...override })).toBeNull();
    }

    const databaseSeconds = async () => {
      const [row] = await db.execute<{ seconds: number }>(
        sql`SELECT extract(epoch FROM clock_timestamp())::double precision AS seconds`,
      );
      return row.seconds;
    };
    const beforeExchange = await databaseSeconds();
    const results = await Promise.all([
      exchangeMcpOAuthGrant(input),
      exchangeMcpOAuthGrant(input),
    ]);
    expect(results.filter((result) => result != null)).toHaveLength(1);
    const issued = results.find(
      (result) => result != null && typeof result !== "string",
    )!;
    expect(issued.expiresIn).toBe(120);
    const [stored] = await db
      .select({ expires: mcpOAuthTokens.expires })
      .from(mcpOAuthTokens);
    const issuedAt = stored.expires.getTime() / 1000 - issued.expiresIn;
    // PostgreSQL can store a fraction of a millisecond that JavaScript truncates.
    expect(issuedAt).toBeGreaterThanOrEqual(beforeExchange - 0.001);
    expect(issuedAt).toBeLessThanOrEqual(await databaseSeconds());
    const request = new Request(resource, {
      headers: { Authorization: `Bearer ${issued.accessToken}` },
    });
    expect(await authenticateMcpOAuthToken(request, resource)).toMatchObject({
      clientId,
      scopes: ["mcp:timelines"],
      extra: { accountOwnerId },
    });
    expect(
      await authenticateMcpOAuthToken(
        request,
        new URL("https://another.example/mcp"),
      ),
    ).toBeNull();
    await revokeMcpOAuthToken(issued.accessToken, "another-client", resource);
    expect(await authenticateMcpOAuthToken(request, resource)).not.toBeNull();
    await revokeMcpOAuthToken(issued.accessToken, clientId, resource);
    expect(await authenticateMcpOAuthToken(request, resource)).toBeNull();
  });
});

describe("MCP OAuth connections", () => {
  beforeEach(cleanDatabase);
  afterEach(() => {
    config.accessTokenTtl = 120;
  });

  async function approve(idleDays: number, maximumDays: number) {
    const owner = await createAccount();
    const code = await issueMcpOAuthGrant({
      accountOwnerId: owner.id,
      clientId,
      redirectUri,
      resource: resource.href,
      challenge,
      scopes: ["mcp:read", "mcp:direct", "mcp:direct-thread"],
      connectionPolicy: { idleDays, maximumDays, clientName: "MCP client" },
    });
    return { owner, code };
  }

  const exchange = (code: string) =>
    exchangeMcpOAuthGrant({
      code,
      verifier,
      clientId,
      resource: resource.href,
    });

  async function connect(idleDays = 30, maximumDays = 90) {
    const { owner, code } = await approve(idleDays, maximumDays);
    const tokens = await exchange(code);
    if (
      tokens == null ||
      typeof tokens === "string" ||
      tokens.refreshToken == null
    )
      throw new Error("Connection issuance failed");
    const [connection] = await db.select().from(mcpOAuthConnections);
    return { owner, code, connection, tokens };
  }

  const refresh = (
    refreshToken: string,
    overrides?: { clientId?: string; requestedScopes?: string[] },
  ) =>
    refreshMcpOAuthToken({
      refreshToken,
      clientId,
      resource: resource.href,
      ...overrides,
    });

  const authenticate = (token: string) =>
    authenticateMcpOAuthToken(
      new Request(resource, { headers: { Authorization: `Bearer ${token}` } }),
      resource,
    );

  async function waitForBlockedTransaction(tx: Transaction) {
    await expect
      .poll(async () => {
        const [row] = await tx.execute<{ waiting: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks
          WHERE NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        ) AS waiting
      `);
        return row.waiting;
      })
      .toBe(true);
  }

  it("starts both connection deadlines at approval even when code redemption is delayed", async () => {
    const { code } = await approve(7, 30);
    const [grant] = await db
      .update(mcpOAuthGrants)
      .set({
        approved: sql`clock_timestamp() - interval '4 minutes'`,
        expires: sql`clock_timestamp() + interval '1 minute'`,
      })
      .returning({ approved: mcpOAuthGrants.approved });
    expect(await exchange(code)).toMatchObject({
      refreshToken: expect.any(String),
    });
    const [connection] = await db.select().from(mcpOAuthConnections);
    const dayMilliseconds = 86_400_000;
    const approved = grant.approved!.getTime();
    expect(connection.approved.getTime()).toBe(approved);
    expect(connection.expires.getTime()).toBe(approved + 7 * dayMilliseconds);
    expect(connection.absoluteExpires.getTime()).toBe(
      approved + 30 * dayMilliseconds,
    );
  });

  it("rotates before the deadline and preserves the original grant when narrowing one access token", async () => {
    const { tokens, connection, owner } = await connect();
    await db
      .update(mcpOAuthTokens)
      .set({ expires: sql`clock_timestamp() - interval '1 second'` });
    await db.update(mcpOAuthConnections).set({
      approved: sql`clock_timestamp() - interval '2 days'`,
      expires: sql`clock_timestamp() + interval '20 seconds'`,
    });
    expect(await authenticate(tokens.accessToken)).toBeNull();
    expect(await authenticate(tokens.refreshToken!)).toBeNull();
    expect(
      await refresh(tokens.refreshToken!, { clientId: "other" }),
    ).toBeNull();
    expect(
      await refresh(tokens.refreshToken!, {
        requestedScopes: ["mcp:followers"],
      }),
    ).toBe("invalid_scope");
    expect(
      await refresh(tokens.refreshToken!, {
        requestedScopes: ["mcp:direct-thread"],
      }),
    ).toBe("invalid_scope");

    const first = await refresh(tokens.refreshToken!, {
      requestedScopes: ["mcp:read"],
    });
    if (first == null || typeof first === "string")
      throw new Error("Refresh failed");
    expect(first.refreshToken).not.toBe(tokens.refreshToken);
    expect(first.scopes).toEqual(["mcp:read"]);
    expect(await authenticate(first.accessToken)).toMatchObject({
      scopes: ["mcp:read"],
      extra: { accountOwnerId: owner.id },
    });
    const [renewed] = await db.select().from(mcpOAuthConnections);
    expect(renewed.expires.getTime()).toBeGreaterThan(
      connection.expires.getTime(),
    );
    expect(renewed.absoluteExpires).toEqual(connection.absoluteExpires);
    const second = await refresh(first.refreshToken!);
    expect(second).toMatchObject({ scopes: tokens.scopes });
    expect(await refresh(tokens.refreshToken!)).toBeNull();
    expect(await authenticate(first.accessToken)).toBeNull();
    expect(await db.select().from(mcpOAuthRefreshTokens)).toHaveLength(0);
  });

  it("caps tokens at the absolute deadline and prunes an ended connection", async () => {
    const { tokens } = await connect(1, 1);
    await db.update(mcpOAuthConnections).set({
      expires: sql`clock_timestamp() + interval '10 seconds'`,
      absoluteExpires: sql`clock_timestamp() + interval '11 seconds'`,
    });
    const renewed = await refresh(tokens.refreshToken!);
    if (renewed == null || typeof renewed === "string")
      throw new Error("Refresh failed");
    expect(renewed.expiresIn).toBeGreaterThan(0);
    expect(renewed.expiresIn).toBeLessThanOrEqual(11);
    const [connection] = await db.select().from(mcpOAuthConnections);
    expect(connection.expires).toEqual(connection.absoluteExpires);
    await pruneMcpOAuthConnections();
    expect(await db.select().from(mcpOAuthRefreshTokens)).toHaveLength(2);

    await db.update(mcpOAuthConnections).set({
      approved: sql`clock_timestamp() - interval '2 days'`,
      expires: sql`clock_timestamp() - interval '1 second'`,
    });
    expect(await authenticate(renewed.accessToken)).toBeNull();
    expect(await refresh(renewed.refreshToken!)).toBeNull();
    await pruneMcpOAuthConnections();
    expect(await db.select().from(mcpOAuthConnections)).toHaveLength(0);
    expect(await db.select().from(mcpOAuthTokens)).toHaveLength(0);
    expect(await db.select().from(mcpOAuthRefreshTokens)).toHaveLength(0);
  });

  it("invalidates the connection if two refreshes use the same token", async () => {
    const { tokens } = await connect();
    const results = await Promise.all([
      refresh(tokens.refreshToken!),
      refresh(tokens.refreshToken!),
    ]);
    const [issued] = results.filter(
      (result) => result != null && typeof result !== "string",
    );
    expect(results.filter((result) => result != null)).toHaveLength(1);
    expect(await authenticate(issued.accessToken)).toBeNull();
    expect(await refresh(issued.refreshToken!)).toBeNull();
  });

  it("checks expiry again after a refresh waits on a connection lock", async () => {
    const { connection, tokens } = await connect();
    let completeRefresh: ReturnType<typeof refresh> | undefined;
    try {
      await db.transaction(async (tx) => {
        await tx
          .select({ id: mcpOAuthConnections.id })
          .from(mcpOAuthConnections)
          .where(eq(mcpOAuthConnections.id, connection.id))
          .for("update");
        completeRefresh = refresh(tokens.refreshToken!);
        await waitForBlockedTransaction(tx);
        // Expire the connection only once the refresh has reached the lock.
        await tx
          .update(mcpOAuthConnections)
          .set({ expires: sql`clock_timestamp()` })
          .where(eq(mcpOAuthConnections.id, connection.id));
      });
    } finally {
      await completeRefresh;
    }
    expect(await completeRefresh).toBeNull();
  });

  it("lets a client retry when the access token expires during refresh", async () => {
    const { connection, tokens } = await connect();
    const issuer = createMcpOAuth(resource.origin);
    const requestRefresh = () =>
      issuer.request("/oauth/mcp/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refreshToken!,
          client_id: clientId,
          resource: resource.href,
        }),
      });
    config.accessTokenTtl = 2;
    let pending: ReturnType<typeof requestRefresh> | undefined;
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`LOCK TABLE ${mcpOAuthTokens} IN SHARE MODE`);
        pending = requestRefresh();
        await waitForBlockedTransaction(tx);
        await tx.execute(sql`SELECT pg_sleep(2)`);
      });
    } finally {
      await pending;
    }
    const delayed = (await pending)!;
    expect(delayed.status).toBe(503);
    expect(delayed.headers.get("Cache-Control")).toBe("no-store");
    expect(await delayed.json()).toEqual({ error: "temporarily_unavailable" });
    expect(await db.select().from(mcpOAuthRefreshTokens)).toMatchObject([
      { consumed: null },
    ]);
    expect(await db.select().from(mcpOAuthTokens)).toHaveLength(1);
    expect(await db.select().from(mcpOAuthConnections)).toMatchObject([
      { expires: connection.expires },
    ]);
    const retried = await requestRefresh();
    expect(retried.status).toBe(200);
    const pair = await retried.json();
    expect(pair).toMatchObject({ refresh_token: expect.any(String) });
    expect(pair.refresh_token).not.toBe(tokens.refreshToken);
  }, 10_000);

  it("cannot issue a valid token after a concurrent disconnect", async () => {
    const { connection, owner, tokens } = await connect();
    const [rotated] = await Promise.all([
      refresh(tokens.refreshToken!),
      disconnectMcpOAuthConnection(owner.id, connection.id),
    ]);
    expect(await authenticate(tokens.accessToken)).toBeNull();
    expect(await refresh(tokens.refreshToken!)).toBeNull();
    expect(typeof rotated).not.toBe("string");
    const active =
      rotated != null && typeof rotated !== "string"
        ? await authenticate(rotated.accessToken)
        : null;
    expect(active).toBeNull();
    expect(await db.select().from(mcpOAuthRefreshTokens)).toHaveLength(0);
  });

  it.each(["dashboard", "access token", "refresh token"])(
    "disconnects only the selected connection through the %s",
    async (method) => {
      const { connection, owner, tokens } = await connect();
      const secondCode = await issueMcpOAuthGrant({
        accountOwnerId: owner.id,
        clientId,
        redirectUri,
        resource: resource.href,
        challenge,
        scopes: ["mcp:read"],
        connectionPolicy: {
          clientName: "MCP client",
          idleDays: 30,
          maximumDays: 90,
        },
      });
      const sibling = await exchangeMcpOAuthGrant({
        code: secondCode,
        verifier,
        clientId,
        resource: resource.href,
      });
      if (
        sibling == null ||
        typeof sibling === "string" ||
        sibling.refreshToken == null
      )
        throw new Error("Second connection failed");

      if (method === "dashboard") {
        await disconnectMcpOAuthConnection(owner.id, connection.id);
      } else {
        const token =
          method === "access token" ? tokens.accessToken : tokens.refreshToken!;
        await revokeMcpOAuthToken(token, clientId, resource);
      }

      expect(await authenticate(tokens.accessToken)).toBeNull();
      expect(await refresh(tokens.refreshToken!)).toBeNull();
      expect(await authenticate(sibling.accessToken)).not.toBeNull();
      expect(await refresh(sibling.refreshToken)).toMatchObject({
        scopes: ["mcp:read"],
        refreshToken: expect.any(String),
      });
    },
  );

  it("revokes the whole connection only for a matching client and resource", async () => {
    const { tokens } = await connect();
    await revokeMcpOAuthToken(tokens.refreshToken!, "other", resource);
    await revokeMcpOAuthToken(
      tokens.accessToken,
      clientId,
      new URL("https://other.example/mcp"),
    );
    expect(await authenticate(tokens.accessToken)).not.toBeNull();
    await revokeMcpOAuthToken(tokens.refreshToken!, clientId, resource);
    expect(await authenticate(tokens.accessToken)).toBeNull();
    expect(await refresh(tokens.refreshToken!)).toBeNull();
  });
});
