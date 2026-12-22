Deployment
==========

Reply target IRI cutover
------------------------

The additive migration creates a unique B-tree index on the parent post ID
and IRI. Before upgrading an existing database, build the same index on a
copy of its data. The ID uses space in the index entry, so an IRI near
PostgreSQL's size limit can fit the original IRI index and exceed the limit
in the composite index. The same entry-size limit applies to posts stored
after the cutover.

To build the index before running the additive migration, run the following
outside a transaction.

~~~~ sql
CREATE UNIQUE INDEX CONCURRENTLY posts_id_iri_idx ON posts (id, iri);
~~~~

The migration accepts this index after checking its validity and definition.
If the build fails, stop the upgrade and inspect the failure. A failed
concurrent build can leave an invalid index, which must be addressed before
retrying.

### Applying the strict constraints

Fresh databases can run the ordinary migration command. On an existing
database with posts that does not yet enforce the reply target constraints,
prepare the cutover before starting the final build. The server's startup
command runs migrations before it starts.

1.  Rehearse the additive migration, backfill and validation on a copy of the
    database to estimate lock and outage times. Take a backup. Stop web and
    worker processes and any other writers before applying the additive
    migration. A parent deletion can clear a legacy reply's only parent link
    until the backfill has populated the IRI. Keep writers stopped through the
    strict cutover.

2.  Run the additive migration from the release checkout with the target
    database's `DATABASE_URL`. The regular migrator can safely replay this
    step when it records the migration.

    ~~~~ bash
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
      -f drizzle/20261130155958_add_in_reply_to_iri/migration.sql
    ~~~~

3.  Check for boosts with reply fields. Review any matches against the backup,
    record their previous values, and clear both fields only on rows confirmed
    to be boosts with incorrect associations. Recompute affected parent reply
    counts and rebuild materialized timelines if rows were corrected. Hold
    the cutover while any row remains unexplained.

    ~~~~ sql
    SELECT id, sharing_id, reply_target_id, in_reply_to_iri
    FROM posts
    WHERE sharing_id IS NOT NULL
      AND (reply_target_id IS NOT NULL OR in_reply_to_iri IS NOT NULL);
    ~~~~

    Backfill linked replies from their current parent. This statement can
    be run again and leaves replies with no local parent as they are.

    ~~~~ sql
    UPDATE posts AS child
    SET in_reply_to_iri = parent.iri
    FROM posts AS parent
    WHERE child.reply_target_id = parent.id
      AND child.sharing_id IS NULL
      AND child.in_reply_to_iri IS DISTINCT FROM parent.iri;
    ~~~~

4.  Run `pnpm run migrate` from the final build using a database connection
    that sets `hollo.reply_target_iri_cutover=ready`. Use Hollo's normal
    database URL, with the setting added to the connection used by this
    one command. The following works in a shell with `DATABASE_URL` already
    exported, including a shell in the final release image.

    ~~~~ bash
    node --input-type=module <<'NODE'
    import { spawnSync } from "node:child_process";

    const url = new URL(process.env.DATABASE_URL);
    const existingOptions = url.searchParams.get("options") ?? "";
    const options = [existingOptions, "-c hollo.reply_target_iri_cutover=ready"];
    url.searchParams.set("options", options.filter(Boolean).join(" "));
    const migration = spawnSync("pnpm", ["run", "migrate"], {
      env: { ...process.env, DATABASE_URL: url.href },
      stdio: "inherit",
    });
    if (migration.error) throw migration.error;
    process.exitCode = migration.status ?? 1;
    NODE
    ~~~~

    The migration takes an exclusive lock during its checks and database
    changes. It times out waiting for the lock and refuses inconsistent
    data. PostgreSQL logs the reason if the migration CLI only reports an exit
    status. Resolve the cause before retrying.

5.  Check that the validated foreign key has
    `ON DELETE SET NULL (reply_target_id)` and `ON UPDATE CASCADE`. Upgrade all
    readers before resuming writes with the final web and worker builds.
    Existing development and test databases with posts follow the same cutover.

    ~~~~ sql
    SELECT convalidated, pg_get_constraintdef(oid)
    FROM pg_constraint
    WHERE conrelid = 'posts'::regclass
      AND conname = 'posts_reply_target_pair_fk';
    ~~~~

A rollback that keeps the database constraints requires a build that writes
both `reply_target_id` and `in_reply_to_iri`. An older build that writes only
`reply_target_id` requires a separate schema rollback.
