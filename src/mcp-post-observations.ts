import { and, eq, notExists, sql } from "drizzle-orm";

import { db, type DatabaseLike } from "./db";
import { mcpPostObservations, type posts } from "./schema";

export function isMcpPostVisible(iri: typeof posts.iri) {
  return notExists(
    db
      .select({ iri: mcpPostObservations.iri })
      .from(mcpPostObservations)
      .where(
        and(
          eq(mcpPostObservations.iri, iri),
          eq(mcpPostObservations.suppressed, true),
        ),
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
