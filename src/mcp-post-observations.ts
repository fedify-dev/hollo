import { and, eq, inArray, lt, notExists, sql } from "drizzle-orm";

import { db, type DatabaseLike } from "./db";
import {
  accountOwners,
  mcpPostChecks,
  mcpPostObservations,
  posts,
} from "./schema";

export type McpPostCheck = {
  iri: string;
  startedAt: string;
  inherited: boolean;
};

export function isMcpPostVisible(iri: typeof posts.iri) {
  return sql`${notExists(
    db
      .select({ iri: mcpPostObservations.iri })
      .from(mcpPostObservations)
      .where(
        and(
          eq(mcpPostObservations.iri, iri),
          eq(mcpPostObservations.suppressed, true),
        ),
      ),
  )} AND ${notExists(
    db
      .select({ iri: mcpPostChecks.iri })
      .from(mcpPostChecks)
      .where(eq(mcpPostChecks.iri, iri)),
  )}`;
}

export async function fenceMcpPostCheck(
  iri: string,
  startedAt: string,
  tx: DatabaseLike,
): Promise<McpPostCheck | null | false> {
  const [eligible] = await tx
    .select({ iri: posts.iri })
    .from(posts)
    .where(
      and(
        eq(posts.iri, iri),
        inArray(posts.visibility, ["public", "unlisted"]),
        notExists(
          tx
            .select({ id: accountOwners.id })
            .from(accountOwners)
            .where(eq(accountOwners.id, posts.accountId)),
        ),
      ),
    )
    .limit(1);
  if (eligible == null) return null;
  const [inserted] = await tx
    .insert(mcpPostChecks)
    .values({ iri, startedAt })
    .onConflictDoNothing()
    .returning({ iri: mcpPostChecks.iri });
  if (inserted != null) return { iri, startedAt, inherited: false };
  const [replaced] = await tx
    .update(mcpPostChecks)
    .set({ startedAt })
    .where(
      and(eq(mcpPostChecks.iri, iri), lt(mcpPostChecks.startedAt, startedAt)),
    )
    .returning({ iri: mcpPostChecks.iri });
  return replaced == null ? false : { iri, startedAt, inherited: true };
}

export async function lockMcpPostCheck(check: McpPostCheck, tx: DatabaseLike) {
  const [current] = await tx
    .select({ iri: mcpPostChecks.iri })
    .from(mcpPostChecks)
    .where(
      and(
        eq(mcpPostChecks.iri, check.iri),
        eq(mcpPostChecks.startedAt, check.startedAt),
      ),
    )
    .for("update");
  return current != null;
}

export async function finishMcpPostCheck(
  check: McpPostCheck,
  tx: DatabaseLike,
) {
  await tx
    .delete(mcpPostChecks)
    .where(
      and(
        eq(mcpPostChecks.iri, check.iri),
        eq(mcpPostChecks.startedAt, check.startedAt),
      ),
    );
}

// Take the observation's timestamp before fetching, not on completion.
// PostgreSQL supplies one clock and preserves submillisecond precision.
export async function beginMcpPostObservation(): Promise<string> {
  const [row] = await db.execute<{ startedAt: string }>(
    sql`SELECT clock_timestamp()::text AS "startedAt"`,
  );
  return row.startedAt;
}

export async function recordMcpPostObservation(
  iri: string,
  startedAt: string,
  suppressed: boolean,
  database: DatabaseLike = db,
) {
  if (suppressed) {
    await database
      .insert(mcpPostObservations)
      .values({ iri, startedAt, suppressed: true })
      .onConflictDoUpdate({
        target: mcpPostObservations.iri,
        // A confirmed denial always hides the object. Retain the newest
        // start time as a lower bound for evidence that can make it visible.
        set: {
          suppressed: true,
          startedAt: sql`GREATEST(${mcpPostObservations.startedAt}, EXCLUDED.started_at)`,
        },
      });
  } else {
    // A successful observation is recorded only for objects with a denial
    // history. An older lookup cannot clear a newer denial.
    const [restored] = await database
      .update(mcpPostObservations)
      .set({ startedAt, suppressed: false })
      .where(
        and(
          eq(mcpPostObservations.iri, iri),
          sql`${mcpPostObservations.startedAt} < ${startedAt}::timestamptz`,
        ),
      )
      .returning({ iri: mcpPostObservations.iri });
    return restored != null;
  }
}
