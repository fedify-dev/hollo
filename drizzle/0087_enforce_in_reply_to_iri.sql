-- Keep the lock and constraint changes in one statement, including when
-- a preceding migration has ended the migrator's transaction.
DO $$
DECLARE
  previous_lock_timeout text := current_setting('lock_timeout');
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  LOCK TABLE "posts" IN ACCESS EXCLUSIVE MODE;
  PERFORM set_config('lock_timeout', previous_lock_timeout, true);

  IF EXISTS (SELECT 1 FROM "posts")
    AND current_setting('hollo.reply_target_iri_cutover', true) IS DISTINCT FROM 'ready'
  THEN
    RAISE EXCEPTION 'Follow the reply target IRI cutover in DEPLOYMENT.md before applying this migration.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "posts" AS child
    LEFT JOIN "posts" AS parent ON parent."id" = child."reply_target_id"
    WHERE (child."reply_target_id" IS NOT NULL
        AND (parent."id" IS NULL OR child."in_reply_to_iri" IS DISTINCT FROM parent."iri"))
      OR (child."sharing_id" IS NOT NULL
        AND (child."reply_target_id" IS NOT NULL OR child."in_reply_to_iri" IS NOT NULL))
  ) THEN
    RAISE EXCEPTION 'Backfill linked reply target IRIs and resolve inconsistent boosts before applying this migration.';
  END IF;

  ALTER TABLE "posts"
    ADD CONSTRAINT "posts_reply_target_iri_check"
      CHECK ("reply_target_id" IS NULL OR "in_reply_to_iri" IS NOT NULL),
    ADD CONSTRAINT "posts_reply_target_pair_fk"
      FOREIGN KEY ("reply_target_id", "in_reply_to_iri") REFERENCES "posts" ("id", "iri")
      MATCH SIMPLE ON DELETE SET NULL ("reply_target_id") ON UPDATE CASCADE,
    ADD CONSTRAINT "posts_share_reply_target_check"
      CHECK ("sharing_id" IS NULL OR ("reply_target_id" IS NULL AND "in_reply_to_iri" IS NULL));
  ALTER TABLE "posts" DROP CONSTRAINT "posts_reply_target_id_posts_id_fk";
END
$$;
