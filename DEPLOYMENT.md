Deployment
==========


Reply target IRI cutover
------------------------

The additive migration creates a unique B-tree index on the parent post ID
and IRI. Before upgrading an existing database, build the same index on a
copy of its data. The ID uses space in the index entry, so an IRI near
PostgreSQL's size limit can fit the original IRI index and exceed the limit
in the composite index.

To build the index before running the additive migration, run the following
outside a transaction.

~~~~ sql
CREATE UNIQUE INDEX CONCURRENTLY posts_id_iri_idx ON posts (id, iri);
~~~~

The migration accepts this index after checking its validity and definition.
If the build fails, stop the upgrade and inspect the failure. A failed
concurrent build can leave an invalid index, which must be addressed before
retrying.
