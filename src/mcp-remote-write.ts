import { sql } from "drizzle-orm";

import { db, type Transaction } from "./db";
import { withPostgresQueryCancellation } from "./db-cancel";

export class McpRemoteWriteUnauthorized extends Error {
  constructor() {
    super("The MCP credential is no longer authorized.");
  }
}

// Only prepared writes belong here: the callback must not fetch remote data.
// Await the transaction itself, not a race against the abort signal. Only a
// successful database acknowledgement may be counted as a committed write.
export async function writePreparedMcpRemote<T>(
  signal: AbortSignal,
  authorize: (tx: Transaction) => Promise<boolean>,
  write: (tx: Transaction) => Promise<T>,
): Promise<T> {
  const active = AbortSignal.any([signal, AbortSignal.timeout(750)]);
  active.throwIfAborted();
  return await withPostgresQueryCancellation(
    active,
    async () =>
      await db.transaction(async (tx) => {
        active.throwIfAborted();
        // PostgreSQL provides a backstop if query cancellation cannot arrive.
        await tx.execute(sql`SET LOCAL statement_timeout = '750ms'`);
        const check = async () => {
          active.throwIfAborted();
          if (!(await authorize(tx))) throw new McpRemoteWriteUnauthorized();
          active.throwIfAborted();
        };
        await check();
        const result = await write(tx);
        await check();
        active.throwIfAborted();
        return result;
      }),
  );
}
