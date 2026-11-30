-- Keep the column and index changes atomic even on a fresh database, since
-- migration 0076 can end the transaction opened by the migrator.
DO $$
BEGIN
  ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "in_reply_to_iri" text;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_attribute
    WHERE attrelid = 'posts'::regclass AND attname = 'in_reply_to_iri'
      AND NOT attisdropped AND atttypid = 'text'::regtype
      AND NOT attnotnull AND NOT atthasdef
  ) THEN
    RAISE EXCEPTION 'The existing posts.in_reply_to_iri column has a different definition.';
  END IF;

  CREATE UNIQUE INDEX IF NOT EXISTS "posts_id_iri_idx" ON "posts" USING btree ("id", "iri");

  IF NOT EXISTS (
    SELECT 1
    FROM pg_index
    WHERE indexrelid = to_regclass('posts_id_iri_idx')
      AND indrelid = 'posts'::regclass
      AND indisunique AND indimmediate AND indisready AND indisvalid
      AND indnkeyatts = 2 AND indnatts = 2
      AND indpred IS NULL AND indexprs IS NULL
      AND pg_get_indexdef(indexrelid, 1, true) = 'id'
      AND pg_get_indexdef(indexrelid, 2, true) = 'iri'
  ) THEN
    RAISE EXCEPTION 'The posts_id_iri_idx index is invalid or has a different definition. Inspect or rebuild it before retrying.';
  END IF;
END
$$;
