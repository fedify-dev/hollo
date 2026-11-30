import { createHash, randomBytes } from "node:crypto";

import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";

import { db, type DatabaseLike, type Transaction } from "./db";
import { MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS } from "./env";
import { getMcpBearerCredential } from "./mcp-bearer";
import { mcpScopeDependencyError } from "./mcp-permissions";
import {
  mcpOAuthConnections,
  mcpOAuthGrants,
  mcpOAuthRefreshTokens,
  mcpOAuthTokens,
  type McpScope,
} from "./schema";
import { uuidv7, type Uuid } from "./uuid";

const grantLifetime = 300;
const dayMilliseconds = 86_400_000;
const clockTimestamp = sql`clock_timestamp()`;
const digest = (value: string, encoding: "hex" | "base64url" = "hex") =>
  createHash("sha256").update(value).digest(encoding);
const secret = (prefix: string) =>
  prefix + randomBytes(32).toString("base64url");

const codePrefix = "hollo_mcp_code_";
const connectionCodePrefix = "hollo_mcp_connection_code_";
const accessPrefix = "hollo_mcp_oauth_";
const connectionAccessPrefix = "hollo_mcp_connection_access_";
const refreshPrefix = "hollo_mcp_connection_refresh_";
const codePattern = /^hollo_mcp_(?:connection_)?code_[A-Za-z0-9_-]{43}$/;
const legacyAccessPattern = /^hollo_mcp_oauth_[A-Za-z0-9_-]{43}$/;
const connectionAccessPattern =
  /^hollo_mcp_connection_access_[A-Za-z0-9_-]{43}$/;
const refreshPattern = /^hollo_mcp_connection_refresh_[A-Za-z0-9_-]{43}$/;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;

type Connection = typeof mcpOAuthConnections.$inferSelect;
type CredentialBinding = Pick<Connection, "clientId" | "resource">;
type IssuedTokens = {
  accessToken: string;
  expiresIn: number;
  scopes: McpScope[];
  refreshToken?: string;
};
const issuanceExpired = Symbol("MCP access token expired during issuance");
type TemporaryIssuanceFailure = "temporarily_unavailable";

export async function issueMcpOAuthGrant(
  grant: Omit<
    typeof mcpOAuthGrants.$inferInsert,
    "hash" | "expires" | "approved"
  >,
): Promise<string> {
  const code = secret(
    grant.connectionPolicy ? connectionCodePrefix : codePrefix,
  );
  await db.insert(mcpOAuthGrants).values({
    ...grant,
    hash: digest(code),
    approved: grant.connectionPolicy ? clockTimestamp : null,
    expires: sql`${clockTimestamp} + ${grantLifetime}::integer * INTERVAL '1 second'`,
  });
  return code;
}

async function databaseNow(tx: Transaction): Promise<Date> {
  const [row] = await tx.execute<{ milliseconds: number }>(
    sql`SELECT (extract(epoch FROM ${clockTimestamp}) * 1000)::double precision AS milliseconds`,
  );
  return new Date(row.milliseconds);
}

async function withTokenIssuance<T>(
  issue: (tx: Transaction) => Promise<T>,
): Promise<T | TemporaryIssuanceFailure> {
  try {
    return await db.transaction(issue);
  } catch (error) {
    if (error === issuanceExpired) return "temporarily_unavailable";
    throw error;
  }
}

async function issueConnectionTokens(
  tx: Transaction,
  connection: Connection,
  scopes: McpScope[],
  now: Date,
): Promise<IssuedTokens> {
  const accessToken = secret(connectionAccessPrefix);
  const refreshToken = secret(refreshPrefix);
  const lifetime = accessLifetime(connection.expires, now);
  const expires = new Date(now.getTime() + lifetime * 1000);
  await tx.insert(mcpOAuthTokens).values({
    hash: digest(accessToken),
    connectionId: connection.id,
    accountOwnerId: connection.accountOwnerId,
    resource: connection.resource,
    clientId: connection.clientId,
    scopes,
    expires,
  });
  await tx.insert(mcpOAuthRefreshTokens).values({
    hash: digest(refreshToken),
    connectionId: connection.id,
  });
  // Sample after the writes, while an expired issuance can still roll back.
  const remaining = expires.getTime() - (await databaseNow(tx)).getTime();
  if (remaining <= 0) throw issuanceExpired;
  // Round a live token with less than a second remaining up to 1.
  const expiresIn = Math.ceil(remaining / 1000);
  return { accessToken, expiresIn, scopes, refreshToken };
}

function accessLifetime(expires: Date, now: Date): number {
  return Math.min(
    MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
    Math.floor((expires.getTime() - now.getTime()) / 1000),
  );
}

function connectionDeadline(
  now: Date,
  idleDays: number,
  absoluteExpires: Date,
) {
  return new Date(
    Math.min(
      now.getTime() + idleDays * dayMilliseconds,
      absoluteExpires.getTime(),
    ),
  );
}

export async function exchangeMcpOAuthGrant(
  input: CredentialBinding & {
    code: string;
    verifier: string;
    redirectUri?: string;
  },
): Promise<IssuedTokens | TemporaryIssuanceFailure | null> {
  if (!codePattern.test(input.code) || !verifierPattern.test(input.verifier)) {
    return null;
  }

  return await withTokenIssuance(async (tx) => {
    const [grant] = await tx
      .delete(mcpOAuthGrants)
      .where(
        and(
          eq(mcpOAuthGrants.hash, digest(input.code)),
          eq(mcpOAuthGrants.clientId, input.clientId),
          input.redirectUri == null
            ? undefined
            : eq(mcpOAuthGrants.redirectUri, input.redirectUri),
          eq(mcpOAuthGrants.resource, input.resource),
          eq(mcpOAuthGrants.challenge, digest(input.verifier, "base64url")),
          gt(mcpOAuthGrants.expires, clockTimestamp),
        ),
      )
      .returning();
    if (grant == null) return null;
    const now = await databaseNow(tx);
    if (grant.expires <= now) return null;

    const {
      accountOwnerId,
      scopes,
      clientId,
      resource,
      connectionPolicy,
      approved,
    } = grant;
    if (!input.code.startsWith(connectionCodePrefix)) {
      if (connectionPolicy != null || approved != null) return null;
      const accessToken = secret(accessPrefix);
      const expiresIn = MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS;
      await tx.insert(mcpOAuthTokens).values({
        hash: digest(accessToken),
        accountOwnerId,
        clientId,
        resource,
        scopes,
        expires: sql`${clockTimestamp} + ${expiresIn}::integer * INTERVAL '1 second'`,
      });
      return { accessToken, expiresIn, scopes };
    }

    if (connectionPolicy == null || approved == null) return null;
    const { idleDays, maximumDays, clientName } = connectionPolicy;
    const absoluteExpires = new Date(
      approved.getTime() + maximumDays * dayMilliseconds,
    );
    const expires = connectionDeadline(approved, idleDays, absoluteExpires);
    if (accessLifetime(expires, now) < 1) return null;

    const connection = {
      id: uuidv7(),
      accountOwnerId,
      clientId,
      resource,
      scopes,
      clientName,
      approved,
      idleDays,
      expires,
      absoluteExpires,
    };
    await tx.insert(mcpOAuthConnections).values(connection);
    return await issueConnectionTokens(tx, connection, scopes, now);
  });
}

export async function refreshMcpOAuthToken(
  input: CredentialBinding & {
    refreshToken: string;
    requestedScopes?: string[];
  },
): Promise<IssuedTokens | TemporaryIssuanceFailure | "invalid_scope" | null> {
  if (!refreshPattern.test(input.refreshToken)) return null;
  const hash = digest(input.refreshToken);
  return await withTokenIssuance(async (tx) => {
    const [candidate] = await tx
      .select({ id: mcpOAuthRefreshTokens.connectionId })
      .from(mcpOAuthRefreshTokens)
      .where(eq(mcpOAuthRefreshTokens.hash, hash));
    if (candidate == null) return null;

    const [connection] = await tx
      .select()
      .from(mcpOAuthConnections)
      .where(
        and(
          eq(mcpOAuthConnections.id, candidate.id),
          eq(mcpOAuthConnections.clientId, input.clientId),
          eq(mcpOAuthConnections.resource, input.resource),
        ),
      )
      .for("update");
    if (connection == null) return null;
    const [token] = await tx
      .select({ consumed: mcpOAuthRefreshTokens.consumed })
      .from(mcpOAuthRefreshTokens)
      .where(eq(mcpOAuthRefreshTokens.hash, hash));
    const now = await databaseNow(tx);
    if (token == null || connection.expires <= now) return null;
    if (token.consumed != null) {
      await tx
        .delete(mcpOAuthConnections)
        .where(eq(mcpOAuthConnections.id, connection.id));
      return null;
    }

    const requested = input.requestedScopes && new Set(input.requestedScopes);
    const scopes =
      requested == null
        ? connection.scopes
        : connection.scopes.filter((scope) => requested.has(scope));
    if (
      (requested != null && scopes.length !== requested.size) ||
      mcpScopeDependencyError(scopes) != null
    )
      return "invalid_scope";

    const expires = connectionDeadline(
      now,
      connection.idleDays,
      connection.absoluteExpires,
    );
    if (accessLifetime(expires, now) < 1) return null;
    await tx
      .update(mcpOAuthRefreshTokens)
      .set({ consumed: now })
      .where(eq(mcpOAuthRefreshTokens.hash, hash));
    await tx
      .update(mcpOAuthConnections)
      .set({ expires })
      .where(eq(mcpOAuthConnections.id, connection.id));
    return await issueConnectionTokens(
      tx,
      { ...connection, expires },
      scopes,
      now,
    );
  });
}

export async function authenticateMcpOAuthToken(
  request: Request,
  resource: URL,
  database: DatabaseLike = db,
) {
  const token = getMcpBearerCredential(request);
  if (
    token == null ||
    (!legacyAccessPattern.test(token) && !connectionAccessPattern.test(token))
  )
    return null;

  const [credential] = await database
    .select({
      clientId: mcpOAuthTokens.clientId,
      scopes: mcpOAuthTokens.scopes,
      expires: mcpOAuthTokens.expires,
      accountOwnerId: mcpOAuthTokens.accountOwnerId,
    })
    .from(mcpOAuthTokens)
    .leftJoin(
      mcpOAuthConnections,
      eq(mcpOAuthTokens.connectionId, mcpOAuthConnections.id),
    )
    .where(
      and(
        eq(mcpOAuthTokens.hash, digest(token)),
        eq(mcpOAuthTokens.resource, resource.href),
        gt(mcpOAuthTokens.expires, clockTimestamp),
        or(
          isNull(mcpOAuthTokens.connectionId),
          gt(mcpOAuthConnections.expires, clockTimestamp),
        ),
      ),
    );
  if (credential == null) return null;
  return {
    token,
    clientId: credential.clientId,
    scopes: credential.scopes,
    expiresAt: Math.floor(credential.expires.getTime() / 1000),
    resource,
    extra: { accountOwnerId: credential.accountOwnerId },
  };
}

export async function revokeMcpOAuthToken(
  token: string,
  clientId: string,
  resource: URL,
): Promise<void> {
  const hash = digest(token);
  if (legacyAccessPattern.test(token)) {
    await db
      .delete(mcpOAuthTokens)
      .where(
        and(
          eq(mcpOAuthTokens.hash, hash),
          eq(mcpOAuthTokens.clientId, clientId),
          eq(mcpOAuthTokens.resource, resource.href),
        ),
      );
    return;
  }
  const tokens = refreshPattern.test(token)
    ? mcpOAuthRefreshTokens
    : connectionAccessPattern.test(token)
      ? mcpOAuthTokens
      : null;
  if (tokens == null) return;
  const [credential] = await db
    .select({ connectionId: tokens.connectionId })
    .from(tokens)
    .where(eq(tokens.hash, hash));
  if (credential?.connectionId == null) return;
  await db
    .delete(mcpOAuthConnections)
    .where(
      and(
        eq(mcpOAuthConnections.id, credential.connectionId),
        eq(mcpOAuthConnections.clientId, clientId),
        eq(mcpOAuthConnections.resource, resource.href),
      ),
    );
}

export async function disconnectMcpOAuthConnection(
  accountOwnerId: Uuid,
  connectionId: Uuid,
): Promise<boolean> {
  const [removed] = await db
    .delete(mcpOAuthConnections)
    .where(
      and(
        eq(mcpOAuthConnections.id, connectionId),
        eq(mcpOAuthConnections.accountOwnerId, accountOwnerId),
      ),
    )
    .returning({ id: mcpOAuthConnections.id });
  return removed != null;
}

export async function pruneMcpOAuthConnections(): Promise<void> {
  await db.transaction(async (tx) => {
    const expired = await tx
      .select({ id: mcpOAuthConnections.id })
      .from(mcpOAuthConnections)
      .where(lte(mcpOAuthConnections.expires, sql`statement_timestamp()`))
      .orderBy(asc(mcpOAuthConnections.expires))
      .limit(50)
      .for("update", { skipLocked: true });
    if (expired.length === 0) return;
    await tx.delete(mcpOAuthConnections).where(
      and(
        inArray(
          mcpOAuthConnections.id,
          expired.map(({ id }) => id),
        ),
        lte(mcpOAuthConnections.expires, clockTimestamp),
      ),
    );
  });
}
