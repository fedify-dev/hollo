import { createHash, randomBytes } from "node:crypto";

import { and, eq, gt, sql } from "drizzle-orm";

import { db, type DatabaseLike } from "./db";
import { MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS } from "./env";
import { getMcpBearerCredential } from "./mcp-bearer";
import { mcpOAuthGrants, mcpOAuthTokens } from "./schema";

const grantLifetime = 300;
const digest = (value: string, encoding: "hex" | "base64url" = "hex") =>
  createHash("sha256").update(value).digest(encoding);
const codePattern = /^hollo_mcp_code_[A-Za-z0-9_-]{43}$/;
const tokenPattern = /^hollo_mcp_oauth_[A-Za-z0-9_-]{43}$/;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;

export async function issueMcpOAuthGrant(
  grant: Omit<typeof mcpOAuthGrants.$inferInsert, "hash" | "expires">,
): Promise<string> {
  const code = "hollo_mcp_code_" + randomBytes(32).toString("base64url");
  await db.insert(mcpOAuthGrants).values({
    ...grant,
    hash: digest(code),
    expires: sql`CURRENT_TIMESTAMP + ${grantLifetime}::integer * INTERVAL '1 second'`,
  });
  return code;
}

export async function exchangeMcpOAuthGrant(input: {
  code: string;
  verifier: string;
  clientId: string;
  redirectUri?: string;
  resource: string;
}) {
  if (!codePattern.test(input.code) || !verifierPattern.test(input.verifier)) {
    return null;
  }

  return await db.transaction(async (tx) => {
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
          gt(mcpOAuthGrants.expires, sql`clock_timestamp()`),
        ),
      )
      .returning({
        accountOwnerId: mcpOAuthGrants.accountOwnerId,
        scopes: mcpOAuthGrants.scopes,
      });
    if (grant == null) return null;

    const accessToken =
      "hollo_mcp_oauth_" + randomBytes(32).toString("base64url");
    await tx.insert(mcpOAuthTokens).values({
      ...grant,
      hash: digest(accessToken),
      clientId: input.clientId,
      resource: input.resource,
      expires: sql`clock_timestamp() + ${MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS}::integer * INTERVAL '1 second'`,
    });
    return {
      accessToken,
      expiresIn: MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      scopes: grant.scopes,
    };
  });
}

export async function authenticateMcpOAuthToken(
  request: Request,
  resource: URL,
  database: DatabaseLike = db,
) {
  const secret = getMcpBearerCredential(request);
  if (secret == null || !tokenPattern.test(secret)) return null;

  const [token] = await database
    .select({
      clientId: mcpOAuthTokens.clientId,
      scopes: mcpOAuthTokens.scopes,
      expires: mcpOAuthTokens.expires,
      accountOwnerId: mcpOAuthTokens.accountOwnerId,
    })
    .from(mcpOAuthTokens)
    .where(
      and(
        eq(mcpOAuthTokens.hash, digest(secret)),
        eq(mcpOAuthTokens.resource, resource.href),
        gt(mcpOAuthTokens.expires, sql`CURRENT_TIMESTAMP`),
      ),
    )
    .limit(1);
  if (token == null) return null;
  return {
    token: secret,
    clientId: token.clientId,
    scopes: token.scopes,
    expiresAt: Math.floor(token.expires.getTime() / 1000),
    resource,
    extra: { accountOwnerId: token.accountOwnerId },
  };
}

export async function revokeMcpOAuthToken(
  token: string,
  clientId: string,
  resource: URL,
): Promise<void> {
  if (!tokenPattern.test(token)) return;
  await db
    .delete(mcpOAuthTokens)
    .where(
      and(
        eq(mcpOAuthTokens.hash, digest(token)),
        eq(mcpOAuthTokens.clientId, clientId),
        eq(mcpOAuthTokens.resource, resource.href),
      ),
    );
}
