import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";

import { db, postgres } from "./db";
import { credentials } from "./schema";

// The default query logger can record bound values. This write binds both
// password hashes, so use the existing pool without that logger.
const passwordWrites = drizzle({ client: postgres, logger: false });

export async function changeAdminPassword(
  currentPassword: string,
  newPassword: string,
) {
  try {
    const [credential, extraCredential] = await db.query.credentials.findMany({
      columns: { email: true, passwordHash: true },
      limit: 2,
    });
    if (credential == null) return "missing";
    if (extraCredential != null) return "ambiguous";

    const { hash, verify } = await import("argon2");
    if (!(await verify(credential.passwordHash, currentPassword))) {
      return "incorrect";
    }
    if (currentPassword === newPassword) return "unchanged";

    const passwordHash = await hash(newPassword);
    const [updated] = await passwordWrites
      .update(credentials)
      .set({ passwordHash })
      .where(
        and(
          eq(credentials.email, credential.email),
          eq(credentials.passwordHash, credential.passwordHash),
        ),
      )
      .returning({ email: credentials.email });
    return updated == null ? "conflict" : "changed";
  } catch {
    // Driver or hashing exceptions can carry sensitive inputs.
    throw new Error("Failed to change the administrator password.");
  }
}
