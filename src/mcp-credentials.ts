import { createHash, randomBytes } from "node:crypto";

import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { db, type DatabaseLike } from "./db";
import { getMcpBearerCredential } from "./mcp-bearer";
import { mcpScopeDependencyError, mcpSupportedScopes } from "./mcp-permissions";
import { mcpManualTokens } from "./schema";
import { type Uuid, uuidv7 } from "./uuid";

const prefix = "hollo_mcp_";
const secretPattern = /^hollo_mcp_[A-Za-z0-9_-]{43}$/;
const tokenHash = (secret: string) =>
  createHash("sha256").update(secret).digest("hex");

const scopesSchema = z
  .array(z.enum(mcpSupportedScopes))
  .min(1)
  .max(mcpSupportedScopes.length)
  .transform((scopes) => [...new Set(scopes)]);

export const manualMcpTokenFields = z.object({
  name: z.string().trim().min(1).max(128),
  scopes: scopesSchema,
  lifetimeDays: z.number().int().min(1).max(365),
});

export const manualMcpTokenInput = manualMcpTokenFields.superRefine(
  ({ scopes }, ctx) => {
    const error = mcpScopeDependencyError(scopes);
    if (error != null) {
      ctx.addIssue({
        code: "custom",
        path: ["scopes"],
        message: error.message,
      });
    }
  },
);

export async function issueManualMcpToken(
  accountOwnerId: Uuid,
  input: z.input<typeof manualMcpTokenInput>,
) {
  const { lifetimeDays, name, scopes } = manualMcpTokenInput.parse(input);
  const id = uuidv7();
  const secret = prefix + randomBytes(32).toString("base64url");
  await db.insert(mcpManualTokens).values({
    id,
    hash: tokenHash(secret),
    name,
    scopes,
    accountOwnerId,
    expires: sql`CURRENT_TIMESTAMP + ${lifetimeDays}::integer * INTERVAL '24 hours'`,
  });
  return { id, secret };
}

export async function listManualMcpTokens(accountOwnerId: Uuid) {
  return await db
    .select({
      id: mcpManualTokens.id,
      name: mcpManualTokens.name,
      scopes: mcpManualTokens.scopes,
      expires: mcpManualTokens.expires,
      revoked: mcpManualTokens.revoked,
    })
    .from(mcpManualTokens)
    .where(eq(mcpManualTokens.accountOwnerId, accountOwnerId))
    .orderBy(desc(mcpManualTokens.created), desc(mcpManualTokens.id));
}

export async function revokeManualMcpToken(accountOwnerId: Uuid, id: Uuid) {
  await db
    .update(mcpManualTokens)
    .set({ revoked: sql`CURRENT_TIMESTAMP` })
    .where(
      and(
        eq(mcpManualTokens.id, id),
        eq(mcpManualTokens.accountOwnerId, accountOwnerId),
        isNull(mcpManualTokens.revoked),
      ),
    );
}

export async function authenticateManualMcpToken(
  request: Request,
  resource: URL,
  database: DatabaseLike = db,
) {
  const secret = getMcpBearerCredential(request);
  if (secret == null || !secretPattern.test(secret)) return null;

  const [token] = await database
    .select({
      id: mcpManualTokens.id,
      accountOwnerId: mcpManualTokens.accountOwnerId,
      scopes: mcpManualTokens.scopes,
      expires: mcpManualTokens.expires,
    })
    .from(mcpManualTokens)
    .where(
      and(
        eq(mcpManualTokens.hash, tokenHash(secret)),
        isNull(mcpManualTokens.revoked),
        gt(mcpManualTokens.expires, sql`CURRENT_TIMESTAMP`),
      ),
    )
    .limit(1);

  if (token == null) return null;
  return {
    token: secret,
    clientId: token.id,
    scopes: token.scopes,
    expiresAt: Math.floor(token.expires.getTime() / 1000),
    resource,
    extra: { accountOwnerId: token.accountOwnerId },
  };
}
