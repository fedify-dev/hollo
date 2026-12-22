import * as vocab from "@fedify/vocab";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Transaction } from "./db";
import { FEDIFY_ORIGIN } from "./env";
import { toDate } from "./federation/date";
import {
  isMcpPostVisible,
  recordMcpPostObservation,
} from "./mcp-post-observations";
import { getMcpOpenVisibility } from "./mcp-remote-post";
import {
  accounts,
  instances,
  type NewAccount,
  type NewPost,
  posts,
} from "./schema";
import { uuidv7 } from "./uuid";
import { sanitizeHtml } from "./xss";

type PreparedAccount = Omit<NewAccount, "id">;
// Stable key reserved for MCP reply-edge writes.
const mcpReplyEdgeLock = 0x4d43505245504c59n;
type PreparedPost = {
  account: PreparedAccount;
  post: Omit<
    NewPost,
    "id" | "accountId" | "replyTargetId" | "type" | "visibility"
  > & {
    type: "Note" | "Article" | "Question";
    visibility: "public" | "unlisted";
  };
  parentIri: string | null;
};

export class McpRemoteStoreConflict extends Error {
  constructor() {
    super("The remote object does not match the stored identity.");
  }
}

function remoteId(url: URL | null, local: URL): url is URL {
  return (
    url != null &&
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    url.hostname !== local.hostname &&
    url.origin !== FEDIFY_ORIGIN?.webOrigin &&
    url.hostname !== FEDIFY_ORIGIN?.handleHost &&
    url.href.length <= 2048
  );
}

function displayUrl(value: URL | vocab.Link | null): string | undefined {
  const url = value instanceof vocab.Link ? value.href : value;
  return url?.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.href.length <= 2048
    ? url.href
    : undefined;
}

// Only an origin-confirmed handle can be written to the shared account table.
// A delegated WebFinger result can resolve an actor without owning this slot.
export function prepareMcpRemoteAccount(
  local: URL,
  actor: vocab.Actor,
  handle: string,
): PreparedAccount | null {
  const projected = projectMcpRemoteAccount(local, actor, handle);
  return projected != null &&
    handle === `@${actor.preferredUsername}@${projected.instanceHost}`
    ? projected
    : null;
}

export function projectMcpRemoteAccount(
  local: URL,
  actor: vocab.Actor,
  handle: string,
): PreparedAccount | null {
  const id = actor.id;
  const inbox = actor.inboxId;
  if (
    !remoteId(id, local) ||
    !remoteId(inbox, local) ||
    inbox.origin !== id.origin
  ) {
    return null;
  }
  const username = actor.preferredUsername?.toString();
  if (username == null || username === "") {
    return null;
  }
  const name = actor.name?.toString().trim() || username;
  return {
    iri: id.href,
    type: vocab.getActorTypeName(actor),
    name: Array.from(name).slice(0, 100).join(""),
    handle,
    bioHtml:
      actor.summary == null ? null : sanitizeHtml(actor.summary.toString()),
    url: displayUrl(actor.url),
    protected: actor.manuallyApprovesFollowers ?? false,
    inboxUrl: inbox.href,
    instanceHost: id.host,
    published: toDate(actor.published),
    fetched: new Date(),
  };
}

// Projection and sanitization happen before opening the DB transaction.
export function prepareMcpRemotePost(
  local: URL,
  object: vocab.Object,
  actor: vocab.Actor,
  handle: string,
  existingQuestionOnly = false,
): PreparedPost | null {
  const account = prepareMcpRemoteAccount(local, actor, handle);
  const id = object.id;
  const visibility = getMcpOpenVisibility(object);
  if (
    account == null ||
    !remoteId(id, local) ||
    object.attributionId?.href !== account.iri ||
    object.attributionId.origin !== id.origin ||
    visibility == null
  )
    return null;
  const type =
    object instanceof vocab.Article
      ? "Article"
      : object instanceof vocab.Note
        ? "Note"
        : existingQuestionOnly && object instanceof vocab.Question
          ? "Question"
          : null;
  if (type == null) return null;
  const published = toDate(object.published);
  const updated = toDate(object.updated);
  const latest = Date.now() + 12 * 60 * 60 * 1000;
  if (
    (published != null && +published > latest) ||
    (updated != null && +updated > latest)
  ) {
    return null;
  }
  const approvals =
    object.interactionPolicy?.canQuote?.automaticApprovals ?? [];
  const quoteApprovalPolicy = approvals.some(
    (url) => url.href === vocab.PUBLIC_COLLECTION.href,
  )
    ? "public"
    : actor.followersId != null &&
        approvals.some((url) => url.href === actor.followersId?.href)
      ? "followers"
      : "nobody";
  return {
    account,
    post: {
      iri: id.href,
      type,
      visibility,
      quoteApprovalPolicy,
      name: type === "Article" ? object.name?.toString().trim() || null : null,
      summary: object.summary?.toString(),
      contentHtml:
        object.content == null ? null : sanitizeHtml(object.content.toString()),
      url: displayUrl(object.url),
      sensitive: object.sensitive ?? false,
      published,
      updated: updated ?? published ?? new Date(),
    },
    parentIri: object.replyTargetId?.href ?? null,
  };
}

export async function saveMcpRemoteAccount(
  tx: Transaction,
  prepared: PreparedAccount,
) {
  await tx
    .insert(instances)
    .values({ host: prepared.instanceHost })
    .onConflictDoNothing();
  await tx
    .insert(accounts)
    .values({ ...prepared, id: uuidv7() })
    .onConflictDoNothing();
  const account = await tx.query.accounts.findFirst({
    where: { iri: { eq: prepared.iri } },
    with: { owner: { columns: { id: true } } },
  });
  if (account == null || account.owner != null)
    throw new McpRemoteStoreConflict();
  return account;
}

export async function saveMcpRemotePost(
  tx: Transaction,
  prepared: PreparedPost,
  observedAt?: string,
  replaceFencedBody = false,
) {
  if (prepared.parentIri != null && prepared.parentIri !== prepared.post.iri) {
    // Take the lock before any row locks. The later ancestry query gets a
    // fresh Read Committed snapshot after any preceding repair commits.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${mcpReplyEdgeLock.toString()}::bigint)`,
    );
  }
  const account = await saveMcpRemoteAccount(tx, prepared.account);
  const [parent] =
    prepared.parentIri == null || prepared.parentIri === prepared.post.iri
      ? []
      : await tx
          .select({ id: posts.id, iri: posts.iri })
          .from(posts)
          .where(
            and(
              eq(posts.iri, prepared.parentIri),
              inArray(posts.visibility, ["public", "unlisted"]),
              isMcpPostVisible(posts.iri),
            ),
          )
          .limit(1)
          .for("share");
  // MCP can refresh a stored poll, but only federation imports poll data.
  const [inserted] =
    prepared.post.type === "Question"
      ? []
      : await tx
          .insert(posts)
          .values({
            ...prepared.post,
            id: uuidv7(
              Math.max(
                0,
                +(
                  prepared.post.published ??
                  prepared.post.updated ??
                  new Date()
                ),
              ),
            ),
            accountId: account.id,
            replyTargetId: parent?.id ?? null,
            inReplyToIri: parent?.iri ?? prepared.parentIri,
          })
          .onConflictDoNothing({ target: posts.iri })
          .returning({ id: posts.id });
  if (inserted != null) {
    if (observedAt != null) {
      await recordMcpPostObservation(prepared.post.iri, observedAt, false, tx);
    }
    return inserted;
  }
  // Only repair a missing edge on a matching remote object.
  const query = tx
    .select({ id: posts.id })
    .from(posts)
    .where(
      and(
        eq(posts.iri, prepared.post.iri),
        eq(posts.accountId, account.id),
        eq(posts.visibility, prepared.post.visibility),
        eq(posts.type, prepared.post.type),
        isNull(posts.sharingId),
      ),
    )
    .limit(1);
  const [existing] = await (observedAt == null
    ? query
    : query.for("no key update"));
  if (existing == null) throw new McpRemoteStoreConflict();
  if (observedAt != null) {
    const observation = await tx.query.mcpPostObservations.findFirst({
      columns: { suppressed: true },
      where: { iri: { eq: prepared.post.iri } },
    });
    const accepted = await recordMcpPostObservation(
      prepared.post.iri,
      observedAt,
      false,
      tx,
    );
    if (
      (accepted && observation?.suppressed) ||
      (replaceFencedBody && (observation == null || accepted))
    ) {
      const { contentHtml, name, summary, url, sensitive, updated } =
        prepared.post;
      await tx
        .update(posts)
        .set({
          contentHtml,
          name,
          summary: summary ?? null,
          url: url ?? null,
          sensitive,
          updated,
        })
        .where(eq(posts.id, existing.id));
    }
  }
  if (parent != null) {
    await tx
      .update(posts)
      .set({ replyTargetId: parent.id, inReplyToIri: parent.iri })
      .where(
        and(
          eq(posts.id, existing.id),
          eq(posts.accountId, account.id),
          eq(posts.visibility, prepared.post.visibility),
          eq(posts.type, prepared.post.type),
          isNull(posts.sharingId),
          isNull(posts.replyTargetId),
          sql`NOT EXISTS (
          WITH RECURSIVE ancestors(id, parent_id) AS (
            SELECT id, reply_target_id FROM posts WHERE id = ${parent.id}
            UNION
            SELECT p.id, p.reply_target_id FROM posts p
            JOIN ancestors a ON p.id = a.parent_id
          )
          SELECT 1 FROM ancestors WHERE id = ${existing.id}
        )`,
        ),
      );
  }
  return existing;
}
