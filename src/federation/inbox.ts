import type { Context, InboxContext } from "@fedify/fedify";
import { quoteInteraction } from "@fedify/interaction-controls";
import {
  Accept,
  type Add,
  Announce,
  Article,
  Block,
  ChatMessage,
  type Create,
  type Delete,
  EmojiReact,
  Follow,
  isActor,
  Like,
  type Object as ActivityObject,
  type Move,
  Note,
  Question,
  QuoteAuthorization,
  QuoteRequest,
  Reject,
  type Remove,
  type Undo,
  type Update,
} from "@fedify/vocab";
import { getLogger } from "@logtape/logtape";
import { and, eq, sql } from "drizzle-orm";

import { db } from "../db";
import { normalizeUnicodeEmoji } from "../emoji";
import {
  createEmojiReactionNotification,
  createFavouriteNotification,
  createFollowNotification,
  createFollowRequestNotification,
  createMentionNotifications,
  createQuotedUpdateNotifications,
  createQuoteNotification,
  createReblogNotification,
  createReplyMentionNotification,
} from "../notification";
import {
  type Account,
  type AccountOwner,
  accountOwners,
  accounts,
  blocks,
  follows,
  likes,
  type NewLike,
  type NewPinnedPost,
  pinnedPosts,
  type Post,
  posts,
  reactions,
} from "../schema";
import { isUuid, type Uuid } from "../uuid";
import {
  persistAccount,
  REFRESH_ACTORS_ON_INTERACTION,
  refreshActorIfStale,
  removeFollower,
  unfollowAccount,
  updateAccountStats,
} from "./account";
import {
  getCanQuoteRule,
  type ASPost,
  getNonBlankPostContent,
  getRecipients,
  isPost,
  persistPollVote,
  persistPost,
  persistSharingPost,
  toUpdate,
  updatePostStats,
} from "./post";
import {
  createQuoteAuthorization,
  createQuoteTargetSubject,
  getQuoteAuthorizationIri,
  isTransientLoaderError,
  verifyQuoteAuthorization,
} from "./quote";
import { getEmojiReactionCustomEmoji } from "./reactions";

const inboxLogger = getLogger(["hollo", "inbox"]);

// Returns true when the local account `localAccountId` has blocked the
// account `remoteAccountId`. Used to silently drop incoming activities
// (Follow, Like, EmojiReact, Announce) directed at a local user from
// someone they have blocked.
async function isBlockedByLocalAccount(
  localAccountId: Uuid,
  remoteAccountId: Uuid,
): Promise<boolean> {
  const result = await db.query.blocks.findFirst({
    where: {
      accountId: { eq: localAccountId },
      blockedAccountId: { eq: remoteAccountId },
    },
  });
  return result != null;
}

type ResolvedReactionTarget = {
  post: Post & { account: Account & { owner: AccountOwner | null } };
  localRecipientHandle: string | null;
};

function getPersistOptions(ctx: InboxContext<void>) {
  return { ...ctx, handleConflictPolicy: "skip" as const };
}

async function resolveReactionTarget(
  ctx: InboxContext<void>,
  objectId: URL,
): Promise<ResolvedReactionTarget | null> {
  const parsed = ctx.parseUri(objectId);
  if (
    parsed?.type === "object" &&
    (parsed.class === Note ||
      parsed.class === Article ||
      parsed.class === Question ||
      parsed.class === ChatMessage)
  ) {
    // oxlint-disable-next-line typescript/dot-notation
    const postId = parsed.values["id"];
    if (isUuid(postId)) {
      const post = await db.query.posts.findFirst({
        where: { id: { eq: postId } },
        with: { account: { with: { owner: true } } },
      });
      if (post != null) {
        // oxlint-disable-next-line typescript/dot-notation
        const handle = parsed.values["username"];
        return {
          post,
          localRecipientHandle: typeof handle === "string" ? handle : null,
        };
      }
    }
  }

  const post = await db.query.posts.findFirst({
    where: { iri: { eq: objectId.href } },
    with: { account: { with: { owner: true } } },
  });
  if (post == null) {
    inboxLogger.debug("Reaction target post not found: {objectId}", {
      objectId: objectId.href,
    });
    return null;
  }
  inboxLogger.debug("Resolved reaction target by IRI fallback: {objectId}", {
    objectId: objectId.href,
  });
  return {
    post,
    localRecipientHandle: post.account.owner?.handle ?? null,
  };
}

export async function onAccountUpdated(
  ctx: InboxContext<void>,
  update: Update,
): Promise<void> {
  const object = await update.getObject();
  if (!isActor(object)) return;
  await persistAccount(db, object, ctx.origin, getPersistOptions(ctx));
}

export async function onAccountDeleted(
  _ctx: InboxContext<void>,
  del: Delete,
): Promise<void> {
  const actorId = del.actorId;
  const objectId = del.objectId;
  if (actorId == null || objectId == null) return;
  if (objectId.href !== actorId.href) return;
  await db.delete(accounts).where(eq(accounts.iri, actorId.href));
}

export async function onFollowed(
  ctx: InboxContext<void>,
  follow: Follow,
): Promise<void> {
  if (follow.id == null) return;
  const actor = await follow.getActor();
  if (!isActor(actor) || actor.id == null) {
    inboxLogger.debug("Invalid actor: {actor}", { actor });
    return;
  }
  const object = await follow.getObject();
  if (!isActor(object) || object.id == null) {
    inboxLogger.debug("Invalid object: {object}", { object });
    return;
  }
  const following = await db.query.accounts.findFirst({
    where: { iri: { eq: object.id.href } },
    with: { owner: true },
  });
  if (following?.owner == null) {
    inboxLogger.debug("Invalid following: {following}", { following });
    return;
  }
  // Silently drop follow requests from blocked actors regardless of
  // whether the target account is protected.  Previously the block
  // only flipped auto-approval on unprotected accounts, so a blocked
  // actor could still queue a pending follow request on a protected
  // one.  The block check runs before `persistAccount` so we don't
  // even spend a network roundtrip refreshing a blocked actor.
  const existingFollower = await db.query.accounts.findFirst({
    where: { iri: { eq: actor.id.href } },
  });
  if (existingFollower != null) {
    const existingBlock = await db.query.blocks.findFirst({
      where: {
        accountId: { eq: following.id },
        blockedAccountId: { eq: existingFollower.id },
      },
    });
    if (existingBlock != null) {
      inboxLogger.debug(
        "Dropping Follow from blocked actor {actorIri} to {targetIri}.",
        { actorIri: actor.id.href, targetIri: object.id.href },
      );
      return;
    }
  }
  const follower = await persistAccount(
    db,
    actor,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (follower == null) return;
  const approves = !following.protected;
  await db
    .insert(follows)
    .values({
      iri: follow.id.href,
      followingId: following.id,
      followerId: follower.id,
      approved: approves ? new Date() : null,
    })
    .onConflictDoNothing();
  if (approves) {
    const orderingKey = `follow:${follower.iri}:${following.iri}`;
    await ctx.sendActivity(
      { username: following.owner.handle },
      actor,
      new Accept({
        id: new URL(
          `#accepts/${follower.iri}`,
          ctx.getActorUri(following.owner.handle),
        ),
        actor: object.id,
        object: follow,
      }),
      {
        orderingKey,
        excludeBaseUris: [new URL(ctx.origin)],
      },
    );
    await updateAccountStats(db, { id: following.id });
    // Create follow notification
    await createFollowNotification(follower, following.owner);
  } else {
    // Create follow request notification for protected accounts
    await createFollowRequestNotification(follower, following.owner);
  }
}

export async function onUnfollowed(
  ctx: InboxContext<void>,
  undo: Undo,
): Promise<void> {
  const object = await undo.getObject({ crossOrigin: "trust" });
  if (!(object instanceof Follow)) return;
  if (object.actorId?.href !== undo.actorId?.href || object.id == null) return;
  const actor = await undo.getActor();
  if (!isActor(actor) || actor.id == null) {
    inboxLogger.debug("Invalid actor: {actor}", { actor });
    return;
  }
  const account = await persistAccount(
    db,
    actor,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (account == null) return;
  const deleted = await db
    .delete(follows)
    .where(
      and(eq(follows.iri, object.id.href), eq(follows.followerId, account.id)),
    )
    .returning({ followingId: follows.followingId });
  if (deleted.length > 0) {
    await updateAccountStats(db, { id: deleted[0].followingId });
  }
}

export async function onFollowAccepted(
  ctx: InboxContext<void>,
  accept: Accept,
): Promise<void> {
  const actor = await accept.getActor();
  if (!isActor(actor) || actor.id == null) {
    inboxLogger.debug("Invalid actor: {actor}", { actor });
    return;
  }
  const account = await persistAccount(
    db,
    actor,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (account == null) return;
  const approveFollowByFollowerIri = async (
    followerIri: string,
  ): Promise<boolean> => {
    const updated = await db
      .update(follows)
      .set({ approved: new Date() })
      .where(
        and(
          eq(
            follows.followerId,
            db
              .select({ id: accounts.id })
              .from(accounts)
              .where(eq(accounts.iri, followerIri)),
          ),
          eq(follows.followingId, account.id),
        ),
      )
      .returning({ followerId: follows.followerId });
    if (updated.length < 1) return false;
    await updateAccountStats(db, { id: updated[0].followerId });
    return true;
  };
  if (accept.objectId != null) {
    const updated = await db
      .update(follows)
      .set({ approved: new Date() })
      .where(
        and(
          eq(follows.iri, accept.objectId.href),
          eq(follows.followingId, account.id),
        ),
      )
      .returning();
    if (updated.length > 0) {
      await updateAccountStats(db, { id: updated[0].followerId });
      return;
    }
  }
  const object = await accept.getObject({ crossOrigin: "trust" });
  if (object instanceof Follow && object.actorId != null) {
    await approveFollowByFollowerIri(object.actorId.href);
  }
}

export async function onFollowRejected(
  ctx: InboxContext<void>,
  reject: Reject,
): Promise<void> {
  const actor = await reject.getActor();
  if (!isActor(actor) || actor.id == null) {
    inboxLogger.debug("Invalid actor: {actor}", { actor });
    return;
  }
  const account = await persistAccount(
    db,
    actor,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (account == null) return;
  const deleteFollowByFollowerIri = async (
    followerIri: string,
  ): Promise<boolean> => {
    const deleted = await db
      .delete(follows)
      .where(
        and(
          eq(
            follows.followerId,
            db
              .select({ id: accounts.id })
              .from(accounts)
              .where(eq(accounts.iri, followerIri)),
          ),
          eq(follows.followingId, account.id),
        ),
      )
      .returning({ followerId: follows.followerId });
    if (deleted.length < 1) return false;
    await updateAccountStats(db, { id: deleted[0].followerId });
    return true;
  };
  if (reject.objectId != null) {
    const deleted = await db
      .delete(follows)
      .where(
        and(
          eq(follows.iri, reject.objectId.href),
          eq(follows.followingId, account.id),
        ),
      )
      .returning();
    if (deleted.length > 0) {
      await updateAccountStats(db, { id: deleted[0].followerId });
      return;
    }
  }
  const object = await reject.getObject({ crossOrigin: "trust" });
  if (object instanceof Follow && object.actorId != null) {
    await deleteFollowByFollowerIri(object.actorId.href);
  }
}

type QuoteRequestReference = {
  quoteIri: string;
  targetIri: string | null;
};

function getQuoteIriFromQuoteRequestId(requestId: URL): string {
  const quoteIri = new URL(requestId.href);
  if (quoteIri.hash === "#quote-request") quoteIri.hash = "";
  return quoteIri.href;
}

async function getQuoteRequestReferenceFromActivity(
  activity: Accept | Reject,
): Promise<QuoteRequestReference | null> {
  const object = await activity.getObject({
    crossOrigin: "trust",
    suppressError: true,
  });
  if (object instanceof QuoteRequest) {
    const quoteIri =
      object.instrumentId?.href ??
      (activity.objectId == null
        ? null
        : getQuoteIriFromQuoteRequestId(activity.objectId));
    if (quoteIri == null) return null;
    return {
      quoteIri,
      targetIri: object.objectId?.href ?? null,
    };
  }
  if (activity.objectId == null) return null;
  return {
    quoteIri: getQuoteIriFromQuoteRequestId(activity.objectId),
    targetIri: null,
  };
}

type ResolvedQuoteRequestResponse = {
  quote: Post & { quoteTargetIri: string };
  target: Post & { account: Account };
  repeatedRejection: boolean;
};

async function resolveQuoteRequestResponse(
  request: QuoteRequestReference,
  responderIri: string | null,
  state: "accepted" | "rejected",
): Promise<ResolvedQuoteRequestResponse | null> {
  const quote = await db.query.posts.findFirst({
    where: { iri: { eq: request.quoteIri } },
    with: { quoteTarget: { with: { account: true } } },
  });
  if (quote == null) return null;
  const repeatedRejection =
    state === "rejected" && quote.quoteState === "rejected";
  if (quote.quoteState !== "pending" && !repeatedRejection) return null;
  const target =
    request.targetIri == null
      ? quote.quoteTarget
      : await db.query.posts.findFirst({
          where: { iri: { eq: request.targetIri } },
          with: { account: true },
        });
  if (target == null) return null;
  if (responderIri == null || responderIri !== target.account.iri) {
    return null;
  }
  const quoteTargetIri = quote.quoteTargetIri;
  if (quoteTargetIri == null) return null;
  if (request.targetIri != null && quoteTargetIri !== request.targetIri) {
    return null;
  }
  return { quote: { ...quote, quoteTargetIri }, target, repeatedRejection };
}

async function commitQuoteRequestState(
  { quote, target }: ResolvedQuoteRequestResponse,
  state: "accepted" | "rejected",
  quoteAuthorizationIri: string | null,
): Promise<boolean> {
  return await db.transaction(async (tx) => {
    // Authorization verification may wait on the network, so only move the
    // quote out of the pending state if no other response has done so.
    const updated = await tx
      .update(posts)
      .set({
        quoteState: state,
        quoteAuthorizationIri,
        quoteTargetId: target.id,
        updated: new Date(),
      })
      .where(
        and(
          eq(posts.id, quote.id),
          eq(posts.quoteState, "pending"),
          eq(posts.quoteTargetIri, quote.quoteTargetIri),
        ),
      )
      .returning({ id: posts.id });
    if (updated.length < 1) return false;
    if (state === "accepted") {
      await tx
        .update(posts)
        .set({ quotesCount: sql`coalesce(${posts.quotesCount}, 0) + 1` })
        .where(eq(posts.id, target.id));
    }
    return true;
  });
}

export async function sendQuoteUpdate(
  ctx: Context<void>,
  quoteIri: string,
): Promise<void> {
  const quote = await db.query.posts.findFirst({
    where: { iri: { eq: quoteIri } },
    with: {
      account: { with: { owner: true } },
      replyTarget: true,
      quoteTarget: true,
      media: true,
      poll: { with: { options: true } },
      mentions: { with: { account: true } },
    },
  });
  if (quote?.account.owner == null) return;
  const activity = toUpdate(quote, ctx);
  const orderingKey = `post:${quote.iri}`;
  const recipients = getRecipients(quote);
  if (recipients.length > 0) {
    await ctx.sendActivity(
      { username: quote.account.owner.handle },
      recipients,
      activity,
      {
        orderingKey,
        excludeBaseUris: [new URL(ctx.origin)],
      },
    );
  }
  if (quote.visibility !== "direct") {
    await ctx.sendActivity(
      { username: quote.account.owner.handle },
      "followers",
      activity,
      {
        orderingKey,
        preferSharedInbox: true,
        excludeBaseUris: [new URL(ctx.origin)],
      },
    );
  }
}

export async function onQuoteRequestAccepted(
  ctx: InboxContext<void>,
  accept: Accept,
): Promise<boolean> {
  const request = await getQuoteRequestReferenceFromActivity(accept);
  if (request == null) return false;
  const authorizationId = accept.resultId;
  if (authorizationId == null) return false;
  const resolved = await resolveQuoteRequestResponse(
    request,
    accept.actorId?.href ?? null,
    "accepted",
  );
  if (resolved == null) return false;
  const verification = await verifyQuoteAuthorization(ctx, {
    authorizationId,
    quoteIri: resolved.quote.iri,
    targetIri: resolved.quote.quoteTargetIri,
    targetAuthorIri: resolved.target.account.iri,
  });
  if (!verification.verified) {
    if (verification.retryable) {
      throw new Error(
        `Failed to dereference the quote authorization ` +
          `${authorizationId.href}; retrying later.`,
      );
    }
    inboxLogger.debug(
      "Ignoring Accept<QuoteRequest> with an unverified authorization: " +
        "{failure}",
      { failure: verification.failure },
    );
    return false;
  }
  const accepted = await commitQuoteRequestState(
    resolved,
    "accepted",
    verification.authorizationIri,
  );
  if (accepted) await sendQuoteUpdate(ctx, request.quoteIri);
  return accepted;
}

export async function onQuoteRequestRejected(
  ctx: InboxContext<void>,
  reject: Reject,
): Promise<boolean> {
  const request = await getQuoteRequestReferenceFromActivity(reject);
  if (request == null) return false;
  const resolved = await resolveQuoteRequestResponse(
    request,
    reject.actorId?.href ?? null,
    "rejected",
  );
  if (resolved == null) return false;
  // Enqueue may have failed after the first rejection was committed. A
  // validated retry can resend the clearing Update without changing its ID.
  const rejected =
    resolved.repeatedRejection ||
    (await commitQuoteRequestState(resolved, "rejected", null));
  if (rejected) await sendQuoteUpdate(ctx, request.quoteIri);
  return rejected;
}

export async function onQuoteAuthorizationDeleted(
  ctx: InboxContext<void>,
  del: Delete,
): Promise<void> {
  const object = await del.getObject({
    crossOrigin: "trust",
    suppressError: true,
  });
  const authorizationIri =
    object instanceof QuoteAuthorization ? object.id?.href : del.objectId?.href;
  const quoteIri =
    object instanceof QuoteAuthorization
      ? object.interactingObjectId?.href
      : null;
  const quote =
    authorizationIri == null
      ? quoteIri == null
        ? null
        : await db.query.posts.findFirst({
            where: { iri: { eq: quoteIri } },
            with: { quoteTarget: { with: { account: true } } },
          })
      : await db.query.posts.findFirst({
          where: { quoteAuthorizationIri: { eq: authorizationIri } },
          with: { quoteTarget: { with: { account: true } } },
        });
  if (quote == null) return;
  if (del.actorId?.href !== quote.quoteTarget?.account.iri) return;
  await db.transaction(async (tx) => {
    await tx
      .update(posts)
      .set({
        quoteState: "revoked",
        quoteAuthorizationIri: null,
        updated: new Date(),
      })
      .where(eq(posts.id, quote.id));
    if (
      quote.quoteTargetId != null &&
      (quote.quoteState == null || quote.quoteState === "accepted")
    ) {
      await tx
        .update(posts)
        .set({
          quotesCount: sql`GREATEST(coalesce(${posts.quotesCount}, 0) - 1, 0)`,
        })
        .where(eq(posts.id, quote.quoteTargetId));
    }
  });
  await sendQuoteUpdate(ctx, quote.iri);
}

async function canAutomaticallyAcceptQuoteRequest(
  ctx: InboxContext<void>,
  target: Post & { account: Account & { owner: AccountOwner | null } },
  quote: Post & { account: Account },
  subject: Note,
): Promise<boolean> {
  if (target.accountId === quote.accountId) return true;
  // A policy match alone must not bypass visibility and block checks.
  if (target.visibility === "direct" || target.visibility === "private") {
    return false;
  }
  const block = await db.query.blocks.findFirst({
    where: {
      RAW: (blocks, { and, eq, or }) =>
        or(
          and(
            eq(blocks.accountId, target.accountId),
            eq(blocks.blockedAccountId, quote.accountId),
          ),
          and(
            eq(blocks.accountId, quote.accountId),
            eq(blocks.blockedAccountId, target.accountId),
          ),
        )!,
    },
  });
  if (block != null) return false;
  const followersUri =
    target.account.owner == null
      ? null
      : ctx.getFollowersUri(target.account.owner.handle);
  const decision = await quoteInteraction.evaluatePolicy(ctx, {
    subject,
    requester: new URL(quote.account.iri),
    async matchesApprovalCollection(collection, actor) {
      if (followersUri == null || collection.href !== followersUri.href) {
        return false;
      }
      if (actor.href !== quote.account.iri) return false;
      const follow = await db.query.follows.findFirst({
        where: {
          RAW: (follows, { and, eq, isNotNull }) =>
            and(
              eq(follows.followerId, quote.accountId),
              eq(follows.followingId, target.accountId),
              isNotNull(follows.approved),
            )!,
        },
      });
      return follow != null;
    },
  });
  if (
    decision.result === "denied" &&
    decision.reason.type === "unverifiableCollection"
  ) {
    // The helper swallows errors from the follower lookup; rethrow so the
    // inbox retries instead of sending a permanent Reject.
    throw new Error(
      `Failed to check the quote approval collection ` +
        `${decision.reason.collection.href}; retrying later.`,
    );
  }
  // Hollo has no manual approval queue, so only automatic approval counts.
  return decision.result === "automatic";
}

export async function onQuoteRequested(
  ctx: InboxContext<void>,
  request: QuoteRequest,
): Promise<void> {
  if (request.objectId == null) return;
  const target = await db.query.posts.findFirst({
    where: { iri: { eq: request.objectId.href } },
    with: { account: { with: { owner: true } } },
  });
  if (target?.account.owner == null) return;
  // Resolve the instrument on an independent copy so the request echoed
  // back in the response keeps the sender's representation.  `clone()` is
  // shallow: an embedded instrument would stay shared, and hydrating it
  // (e.g., its `attributedTo`) would leak into the echoed request.  Replace
  // this round trip with `deepClone()` once Fedify provides it
  // (fedify-dev/fedify#1243).  Unlike the helper, this lookup does not
  // suppress errors, so transient failures are retried.
  const resolving = await QuoteRequest.fromJsonLd(
    await request.toJsonLd({ contextLoader: ctx.contextLoader }),
    { documentLoader: ctx.documentLoader, contextLoader: ctx.contextLoader },
  );
  let instrument: ActivityObject | null;
  try {
    instrument = await resolving.getInstrument({
      documentLoader: ctx.documentLoader,
      contextLoader: ctx.contextLoader,
    });
  } catch (error) {
    if (isTransientLoaderError(error)) throw error;
    inboxLogger.debug(
      "Failed to resolve the QuoteRequest instrument: {error}",
      {
        error,
      },
    );
    return;
  }
  if (instrument == null) return;
  const subject = createQuoteTargetSubject(
    target,
    getCanQuoteRule(target, ctx),
  );
  const verification = await quoteInteraction.verifyRequest(ctx, {
    request: resolving.clone({ object: subject, instrument }),
    documentLoader: ctx.documentLoader,
  });
  if (!verification.verified) {
    inboxLogger.debug("Ignoring an unverified QuoteRequest: {failure}", {
      failure: verification.failure,
    });
    return;
  }
  const quoteActorIri = verification.requester.href;
  const existingQuote = await db.query.posts.findFirst({
    where: { iri: { eq: verification.interactingObjectId.href } },
  });
  if (existingQuote?.quoteState === "revoked") return;
  const persistedQuote = await persistPost(
    db,
    verification.interactingObject,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (persistedQuote == null) return;
  if (persistedQuote.account.owner != null) return;
  if (persistedQuote.account.iri !== quoteActorIri) return;
  if (persistedQuote.quoteTargetIri !== target.iri) return;

  const wasAccepted =
    existingQuote?.quoteState === "accepted" &&
    (existingQuote.quoteTargetId === target.id ||
      existingQuote.quoteTargetIri === target.iri);
  const previousAcceptedTargetId =
    existingQuote?.quoteState === "accepted"
      ? existingQuote.quoteTargetId
      : null;
  const accepted =
    wasAccepted ||
    (await canAutomaticallyAcceptQuoteRequest(
      ctx,
      target,
      persistedQuote,
      subject,
    ));
  const authorizationIri = getQuoteAuthorizationIri(target, persistedQuote);
  const committed = await db.transaction(async (tx) => {
    const changed = await tx
      .update(posts)
      .set({
        quoteTargetId: target.id,
        quoteTargetIri: target.iri,
        quoteState: accepted ? "accepted" : "rejected",
        quoteAuthorizationIri: accepted ? authorizationIri : null,
        updated: new Date(),
      })
      .where(
        and(
          eq(posts.id, persistedQuote.id),
          sql`${posts.quoteState} IS DISTINCT FROM 'revoked'`,
        ),
      )
      .returning({ id: posts.id });
    if (changed.length < 1) return false;
    // Create may have accepted and counted the instrument while this
    // request was being verified. Recount instead of incrementing.
    await updatePostStats(tx, { id: target.id });
    if (
      previousAcceptedTargetId != null &&
      previousAcceptedTargetId !== target.id
    ) {
      await updatePostStats(tx, { id: previousAcceptedTargetId });
    }
    return true;
  });
  if (!committed) return;
  if (accepted) {
    await createQuoteNotification(
      persistedQuote.account,
      persistedQuote,
      target,
    );
  }

  const recipient = {
    id: new URL(persistedQuote.account.iri),
    inboxId: new URL(persistedQuote.account.inboxUrl),
    endpoints:
      persistedQuote.account.sharedInboxUrl == null
        ? null
        : {
            sharedInbox: new URL(persistedQuote.account.sharedInboxUrl),
          },
  };
  // Same ID shape Fedify assigns to activities sent without one.
  const responseType = accepted ? "Accept" : "Reject";
  const responseId = new URL(
    `/#${responseType}/${crypto.randomUUID()}`,
    ctx.origin,
  );
  const response = accepted
    ? quoteInteraction.createAccept({
        mode: "polite",
        id: responseId,
        actor: new URL(target.account.iri),
        request,
        authorization: createQuoteAuthorization(
          target,
          persistedQuote,
          authorizationIri,
        ),
        to: recipient.id,
      })
    : quoteInteraction.createReject({
        mode: "polite",
        id: responseId,
        actor: new URL(target.account.iri),
        request,
        to: recipient.id,
      });
  await ctx.sendActivity(
    { username: target.account.owner.handle },
    recipient,
    response,
  );
}

export async function onBlocked(
  ctx: InboxContext<void>,
  block: Block,
): Promise<void> {
  const blocker = await block.getActor();
  if (blocker == null) return;
  const object = ctx.parseUri(block.objectId);
  if (block.objectId == null || object?.type !== "actor") return;
  const blocked = await db.query.accountOwners.findFirst({
    with: { account: true },
    where: { handle: { eq: object.identifier } },
  });
  if (blocked == null) return;
  const blockerAccount = await persistAccount(
    db,
    blocker,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (blockerAccount == null) return;
  const result = await db
    .insert(blocks)
    .values({
      accountId: blockerAccount.id,
      blockedAccountId: blocked.id,
    })
    .onConflictDoNothing()
    .returning();
  if (result.length < 1) return;
  await unfollowAccount(
    db,
    ctx,
    { ...blocked.account, owner: blocked },
    blockerAccount,
  );
  await removeFollower(
    db,
    ctx,
    { ...blocked.account, owner: blocked },
    blockerAccount,
  );
}

export async function onUnblocked(
  ctx: InboxContext<void>,
  undo: Undo,
): Promise<void> {
  const object = await undo.getObject({ crossOrigin: "trust" });
  if (
    !(object instanceof Block) ||
    undo.actorId?.href !== object.actorId?.href
  ) {
    return;
  }
  const actor = await undo.getActor();
  if (actor == null) return;
  const blocker = await persistAccount(
    db,
    actor,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (blocker == null) return;
  const target = ctx.parseUri(object.objectId);
  if (target?.type !== "actor") return;
  await db
    .delete(blocks)
    .where(
      and(
        eq(blocks.accountId, blocker.id),
        eq(
          blocks.blockedAccountId,
          db
            .select({ accountId: accountOwners.id })
            .from(accountOwners)
            .where(eq(accountOwners.handle, target.identifier)),
        ),
      ),
    );
}

export async function onCreated(
  ctx: InboxContext<void>,
  create: Create,
): Promise<void> {
  const object = await create.getObject();
  if (
    object instanceof Note &&
    object.replyTargetId != null &&
    object.attributionId != null &&
    object.name != null &&
    getNonBlankPostContent(object) == null
  ) {
    await onVoted(ctx, object);
  } else if (isPost(object)) {
    await onPostCreated(ctx, create, object);
  } else {
    inboxLogger.debug("Unsupported object on Create: {object}", { object });
  }
}

async function onPostCreated(
  ctx: InboxContext<void>,
  create: Create,
  object: ASPost,
): Promise<void> {
  // Avoid wrapping persistPost() in an explicit transaction.
  // It may fetch remote ActivityPub objects, preview cards, and media files.
  const post = await persistPost(db, object, ctx.origin, {
    ...getPersistOptions(ctx),
    documentLoader: ctx.documentLoader,
    replyTargetFailure:
      create.actorId != null &&
      create.actorId.href === object.attributionId?.href
        ? "direct-inbox"
        : undefined,
  });
  if (post?.replyTargetId != null) {
    await updatePostStats(db, { id: post.replyTargetId });
  }
  if (
    post?.quoteTargetId != null &&
    (post.quoteState == null || post.quoteState === "accepted")
  ) {
    await updatePostStats(db, { id: post.quoteTargetId });
  }

  // Refresh actor if stale (fire-and-forget)
  if (post?.account != null) {
    refreshActorIfStale(db, post.account, ctx.origin, ctx);
  }

  // Create mention notification for reply target author (if this is a reply)
  // and mention notifications for other mentioned local users
  if (post != null) {
    let replyTargetAuthorId: typeof post.accountId | null = null;

    // If this is a reply, create a "mention" notification for the original
    // post author. Mastodon clients render this as a reply based on the
    // attached status's in_reply_to_account_id.
    if (post.replyTargetId != null) {
      const replyTarget = await db.query.posts.findFirst({
        where: { id: { eq: post.replyTargetId } },
        with: {
          account: { with: { owner: true } },
        },
      });

      if (replyTarget != null) {
        replyTargetAuthorId = replyTarget.accountId;

        await createReplyMentionNotification(post.account, post, replyTarget);
      }
    }

    // Create mention notifications for mentioned local users
    // Skip the reply target author since they already got a reply mention.
    if (post.mentions.length > 0) {
      const mentionedAccountsWithOwners = await db.query.accounts.findMany({
        where: {
          RAW: (accounts, { inArray }) =>
            inArray(
              accounts.id,
              post.mentions.map((m) => m.accountId),
            ),
        },
        with: { owner: true },
      });

      await createMentionNotifications(
        post,
        mentionedAccountsWithOwners,
        replyTargetAuthorId,
      );
    }

    // Create quote notification if this post quotes another post
    if (
      post.quoteTargetId != null &&
      (post.quoteState == null || post.quoteState === "accepted")
    ) {
      const quoteTarget = await db.query.posts.findFirst({
        where: { id: { eq: post.quoteTargetId } },
        with: {
          account: { with: { owner: true } },
        },
      });

      if (quoteTarget != null) {
        await createQuoteNotification(post.account, post, quoteTarget);
      }
    }
  }

  if (
    post?.replyTargetId != null &&
    (post.visibility === "public" || post.visibility === "unlisted")
  ) {
    const replyTarget = await db.query.posts.findFirst({
      where: { id: { eq: post.replyTargetId } },
      with: {
        account: { with: { owner: true } },
        replyTarget: true,
        quoteTarget: true,
        media: true,
        poll: { with: { options: true } },
        mentions: { with: { account: true } },
      },
    });
    if (replyTarget?.account.owner != null) {
      const orderingKey = `post:${replyTarget.iri}`;
      await ctx.forwardActivity(
        { username: replyTarget.account.owner.handle },
        "followers",
        {
          skipIfUnsigned: true,
          preferSharedInbox: true,
          excludeBaseUris: [new URL(ctx.origin)],
        },
      );
      await ctx.sendActivity(
        { username: replyTarget.account.owner.handle },
        "followers",
        toUpdate(replyTarget, ctx),
        {
          orderingKey,
          preferSharedInbox: true,
          excludeBaseUris: [new URL(ctx.origin)],
        },
      );
    }
  }
}

export async function onPostUpdated(
  ctx: InboxContext<void>,
  update: Update,
): Promise<void> {
  const object = await update.getObject();
  if (!isPost(object)) return;

  const updateActorId = update.actorId;
  const objectId = object.id;
  const attributionId = object.attributionId;
  if (updateActorId == null || objectId == null || attributionId == null) {
    return;
  }
  // Authorization: a remote `Update` may overwrite (or first-materialize)
  // a cached post under another instance's authority through several
  // distinct routes:
  //
  //   - the `Update` actor is on a different origin than the post's
  //     claimed author,
  //   - the embedded object's `id` is on a different origin than its
  //     `attributedTo`, masquerading evil-hosted content as another
  //     actor's post.
  //
  // Require all three origins (actor, object id, attribution) to match
  // before trusting the embedded object.
  if (
    updateActorId.origin !== attributionId.origin ||
    objectId.origin !== attributionId.origin
  ) {
    inboxLogger.debug(
      "Refused Update of {postIri} from {actorIri}: " +
        "actor/object/attribution origins do not all match " +
        "(attribution: {attributionIri}).",
      {
        postIri: objectId.href,
        actorIri: updateActorId.href,
        attributionIri: attributionId.href,
      },
    );
    return;
  }

  // Get post ID before update to find quote posts
  const existingPost = await db.query.posts.findFirst({
    where: { iri: { eq: objectId.href } },
  });

  // A rejected update must not create notifications.
  const updatedPost = await persistPost(db, object, ctx.origin, {
    ...getPersistOptions(ctx),
    documentLoader: ctx.documentLoader,
    replyTargetFailure:
      existingPost != null && updateActorId.href === attributionId.href
        ? "direct-inbox"
        : undefined,
  });
  if (updatedPost == null) return;

  // Create quoted_update notifications for users who quoted this post
  if (existingPost != null) {
    const quotePosts = await db.query.posts.findMany({
      where: {
        RAW: (posts, { and, eq, isNull, or }) =>
          and(
            eq(posts.quoteTargetId, existingPost.id),
            or(eq(posts.quoteState, "accepted"), isNull(posts.quoteState)),
          )!,
      },
      with: {
        account: { with: { owner: true } },
      },
    });

    if (quotePosts.length > 0) {
      const quoteAuthors = quotePosts.map((qp) => qp.account);
      await createQuotedUpdateNotifications(existingPost, quoteAuthors);
    }
  }
}

export async function onPostDeleted(
  _ctx: InboxContext<void>,
  del: Delete,
): Promise<void> {
  const actorId = del.actorId;
  const objectId = del.objectId;
  if (actorId == null || objectId == null) return;
  const deletedPost = await db.transaction(async (tx) => {
    const existingPost = await tx.query.posts.findFirst({
      where: { iri: { eq: objectId.href } },
      with: { account: true },
    });
    if (existingPost == null) return;
    // Only an actor from the same origin as the post's author may delete it.
    // Without this check, any federated actor could remove cached posts
    // belonging to any other actor by guessing or harvesting their IRIs.
    if (new URL(existingPost.account.iri).origin !== actorId.origin) {
      inboxLogger.debug(
        "Refused Delete of {postIri} from {actorIri}: " +
          "actor is not from the post author's origin.",
        { postIri: objectId.href, actorIri: actorId.href },
      );
      return;
    }
    const [deleted] = await tx
      .delete(posts)
      .where(eq(posts.id, existingPost.id))
      .returning({
        replyTargetId: posts.replyTargetId,
        sharingId: posts.sharingId,
        quoteTargetId: posts.quoteTargetId,
      });
    return deleted;
  });
  if (deletedPost == null) return;

  // Commit the deletion before refreshing derived counters.
  const relatedIds = new Set([
    deletedPost.replyTargetId,
    deletedPost.sharingId,
    deletedPost.quoteTargetId,
  ]);
  for (const id of relatedIds) {
    if (id == null) continue;
    try {
      await updatePostStats(db, { id });
    } catch (error) {
      inboxLogger.error(
        "Failed to refresh counters for post {postId}: {error}",
        {
          postId: id,
          error,
        },
      );
    }
  }
}

export async function onPostShared(
  ctx: InboxContext<void>,
  announce: Announce,
): Promise<void> {
  const object = await announce.getObject();
  if (!isPost(object)) return;
  // If the announced post is local and its owner has blocked the
  // announcer, silently drop the entire activity (no share record,
  // no forwarding, no notification).
  const announcedIri = object.id?.href;
  const announcerIri = announce.actorId?.href;
  if (announcedIri != null && announcerIri != null) {
    const sharedPost = await db.query.posts.findFirst({
      where: { iri: { eq: announcedIri } },
      with: { account: { with: { owner: true } } },
    });
    if (sharedPost?.account.owner != null) {
      const sharerAccount = await db.query.accounts.findFirst({
        where: { iri: { eq: announcerIri } },
      });
      if (
        sharerAccount != null &&
        (await isBlockedByLocalAccount(sharedPost.accountId, sharerAccount.id))
      ) {
        return;
      }
    }
  }
  const post = await persistSharingPost(
    db,
    announce,
    object,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (post == null || !post.isNew) return;
  if (post?.sharingId != null) {
    await updatePostStats(db, { id: post.sharingId });
  }
  // Refresh actor if stale (fire-and-forget)
  if (post?.account != null) {
    refreshActorIfStale(db, post.account, ctx.origin, ctx);
  }
  if (post?.sharing?.account?.owner != null) {
    await ctx.forwardActivity(
      { username: post.sharing.account.owner.handle },
      "followers",
      { skipIfUnsigned: true },
    );
  }
  // Create reblog notification
  if (post?.sharing != null && post.account != null) {
    await createReblogNotification(post.account, post.sharing);
  }
}

export async function onPostUnshared(
  ctx: InboxContext<void>,
  undo: Undo,
): Promise<void> {
  const object = await undo.getObject({ crossOrigin: "trust" });
  if (!(object instanceof Announce)) return;
  if (object.actorId?.href !== undo.actorId?.href) return;
  const sharer = object.actorId;
  const originalPost = object.objectId;
  if (sharer == null || originalPost == null) return;
  const original = await db.transaction(async (tx) => {
    const original = await tx.query.posts.findFirst({
      with: {
        account: { with: { owner: true } },
      },
      where: { iri: { eq: originalPost.href } },
    });
    if (original == null) return null;
    const deleted = await tx
      .delete(posts)
      .where(
        and(
          eq(
            posts.accountId,
            db
              .select({ id: accounts.id })
              .from(accounts)
              .where(eq(accounts.iri, sharer.href)),
          ),
          eq(posts.sharingId, original.id),
        ),
      )
      .returning();
    if (deleted.length > 0 && deleted[0].sharingId != null) {
      await updatePostStats(tx, { id: deleted[0].sharingId });
    }
    return original;
  });
  if (original?.account.owner != null) {
    await ctx.forwardActivity(
      { username: original.account.owner.handle },
      "followers",
      { skipIfUnsigned: true },
    );
  }
}

export async function onPostPinned(
  ctx: InboxContext<void>,
  add: Add,
): Promise<void> {
  if (add.targetId == null) return;
  const object = await add.getObject();
  if (!isPost(object)) return;
  const accountList = await db.query.accounts.findMany({
    where: { featuredUrl: { eq: add.targetId.href } },
  });
  const post = await persistPost(
    db,
    object,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (post == null) return;
  for (const account of accountList) {
    await db.insert(pinnedPosts).values({
      postId: post.id,
      accountId: account.id,
    } satisfies NewPinnedPost);
  }
}

export async function onPostUnpinned(
  ctx: InboxContext<void>,
  remove: Remove,
): Promise<void> {
  if (remove.targetId == null) return;
  const object = await remove.getObject();
  if (!isPost(object)) return;
  const accountList = await db.query.accounts.findMany({
    where: { featuredUrl: { eq: remove.targetId.href } },
  });
  const post = await persistPost(
    db,
    object,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (post == null) return;
  for (const account of accountList) {
    await db
      .delete(pinnedPosts)
      .where(
        and(
          eq(pinnedPosts.postId, post.id),
          eq(pinnedPosts.accountId, account.id),
        ),
      );
  }
}

export async function onLiked(
  ctx: InboxContext<void>,
  like: Like,
): Promise<void> {
  if (like.content != null) {
    await onEmojiReactionAdded(ctx, like);
    return;
  }
  if (like.objectId == null) return;
  const target = await resolveReactionTarget(ctx, like.objectId);
  if (target == null) return;
  const actor = await like.getActor();
  if (actor == null) return;
  const account = await persistAccount(
    db,
    actor,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (account == null) return;
  if (
    target.post.account.owner != null &&
    (await isBlockedByLocalAccount(target.post.accountId, account.id))
  ) {
    return;
  }
  // Refresh actor if stale (fire-and-forget) when interaction refresh is enabled
  if (REFRESH_ACTORS_ON_INTERACTION) {
    refreshActorIfStale(db, account, ctx.origin, ctx);
  }
  await db.transaction(async (tx) => {
    await tx
      .insert(likes)
      .values({
        postId: target.post.id,
        accountId: account.id,
      } satisfies NewLike)
      .onConflictDoNothing({
        target: [likes.postId, likes.accountId],
      });
    await updatePostStats(tx, { id: target.post.id });
  });
  if (target.localRecipientHandle != null) {
    await ctx.forwardActivity(
      { username: target.localRecipientHandle },
      "followers",
      { skipIfUnsigned: true },
    );
  } else {
    inboxLogger.debug("Skip forwarding Like for non-local target: {objectId}", {
      objectId: like.objectId.href,
    });
  }
  // Create favourite notification
  await createFavouriteNotification(account, target.post);
}

export async function onUnliked(
  ctx: InboxContext<void>,
  undo: Undo,
): Promise<void> {
  const object = await undo.getObject({ crossOrigin: "trust" });
  if (
    !(object instanceof Like) ||
    object.actorId?.href !== undo.actorId?.href
  ) {
    return;
  }
  const like = object;
  if (like.content != null) {
    await onEmojiReactionRemoved(ctx, undo);
    return;
  }
  if (like.objectId == null) return;
  const target = await resolveReactionTarget(ctx, like.objectId);
  if (target == null) return;
  const actor = await like.getActor();
  if (actor == null) return;
  const account = await persistAccount(
    db,
    actor,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (account == null) return;
  await db.transaction(async (tx) => {
    await tx
      .delete(likes)
      .where(
        and(eq(likes.postId, target.post.id), eq(likes.accountId, account.id)),
      );
    await updatePostStats(tx, { id: target.post.id });
  });
  if (target.localRecipientHandle != null) {
    await ctx.forwardActivity(
      { username: target.localRecipientHandle },
      "followers",
      { skipIfUnsigned: true },
    );
  } else {
    inboxLogger.debug(
      "Skip forwarding Undo<Like> for non-local target: {objectId}",
      { objectId: like.objectId.href },
    );
  }
}

export async function onEmojiReactionAdded(
  ctx: InboxContext<void>,
  react: EmojiReact | Like,
): Promise<void> {
  if (react.content == null || react.objectId == null) return;
  const content = react.content.toString().trim();
  const emoji =
    content.startsWith(":") && content.endsWith(":")
      ? content
      : normalizeUnicodeEmoji(content);
  if (emoji == null || emoji === "") return;
  const target = await resolveReactionTarget(ctx, react.objectId);
  if (target == null) return;
  const actor = await react.getActor();
  if (actor == null) return;
  const account = await persistAccount(
    db,
    actor,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (account == null) return;
  if (
    target.post.account.owner != null &&
    (await isBlockedByLocalAccount(target.post.accountId, account.id))
  ) {
    return;
  }
  // Refresh actor if stale (fire-and-forget) when interaction refresh is enabled
  if (REFRESH_ACTORS_ON_INTERACTION) {
    refreshActorIfStale(db, account, ctx.origin, ctx);
  }
  const { customEmoji, emojiIri } = await getEmojiReactionCustomEmoji(
    react,
    emoji,
  );
  await db
    .insert(reactions)
    .values({
      postId: target.post.id,
      accountId: account.id,
      emoji,
      customEmoji: customEmoji?.href,
      emojiIri: emojiIri?.href,
    })
    .onConflictDoNothing({
      target: [reactions.postId, reactions.accountId, reactions.emoji],
    });
  if (target.localRecipientHandle != null) {
    await ctx.forwardActivity(
      { username: target.localRecipientHandle },
      "followers",
      {
        skipIfUnsigned: true,
      },
    );
  } else {
    inboxLogger.debug(
      "Skip forwarding EmojiReact for non-local target: {objectId}",
      { objectId: react.objectId.href },
    );
  }
  // Create emoji reaction notification
  await createEmojiReactionNotification(account, target.post);
}

export async function onEmojiReactionRemoved(
  ctx: InboxContext<void>,
  undo: Undo,
): Promise<void> {
  const object = await undo.getObject({ crossOrigin: "trust" });
  if (
    !(object instanceof Like || object instanceof EmojiReact) ||
    object.actorId?.href !== undo.actorId?.href ||
    object.content == null ||
    object.objectId == null
  ) {
    return;
  }
  const content = object.content.toString().trim();
  const emoji =
    content.startsWith(":") && content.endsWith(":")
      ? content
      : normalizeUnicodeEmoji(content);
  if (content === "") return;
  const actor = await undo.getActor();
  if (actor == null) return;
  const account = await persistAccount(
    db,
    actor,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (account == null) return;
  const target = await resolveReactionTarget(ctx, object.objectId);
  if (target == null) return;
  const deleteReaction = (emojiCode: string) =>
    db
      .delete(reactions)
      .where(
        and(
          eq(reactions.postId, target.post.id),
          eq(reactions.accountId, account.id),
          eq(reactions.emoji, emojiCode),
        ),
      )
      .returning({ emoji: reactions.emoji });
  // Undo must also remove raw content accepted before Unicode validation.
  const deleted = await deleteReaction(emoji ?? content);
  if (emoji == null && deleted.length < 1) return;
  if (deleted.length < 1 && emoji !== content) {
    await deleteReaction(content);
  }
  if (target.localRecipientHandle != null) {
    await ctx.forwardActivity(
      { username: target.localRecipientHandle },
      "followers",
      {
        skipIfUnsigned: true,
      },
    );
  } else {
    inboxLogger.debug(
      "Skip forwarding Undo<EmojiReact> for non-local target: {objectId}",
      { objectId: object.objectId.href },
    );
  }
}

async function onVoted(ctx: InboxContext<void>, object: Note): Promise<void> {
  const vote = await db.transaction((tx) =>
    persistPollVote(tx, object, ctx.origin, getPersistOptions(ctx)),
  );
  if (vote == null) return;
  const post = await db.query.posts.findFirst({
    with: {
      account: { with: { owner: true } },
      replyTarget: true,
      quoteTarget: true,
      media: true,
      poll: {
        with: {
          options: { orderBy: { index: "asc" } },
          votes: { with: { account: true } },
        },
      },
      mentions: { with: { account: true } },
    },
    where: { pollId: { eq: vote.pollId } },
  });
  if (post?.account.owner == null || post.poll == null) return;
  const orderingKey = `post:${post.iri}`;
  await ctx.sendActivity(
    { username: post.account.owner.handle },
    post.poll.votes.map((v) => ({
      id: new URL(v.account.iri),
      inboxId: new URL(v.account.inboxUrl),
      endpoints:
        v.account.sharedInboxUrl == null
          ? null
          : {
              sharedInbox: new URL(v.account.sharedInboxUrl),
            },
    })),
    toUpdate(post, ctx),
    {
      orderingKey,
      preferSharedInbox: true,
      excludeBaseUris: [new URL(ctx.origin)],
    },
  );
}

export async function onAccountMoved(
  ctx: InboxContext<void>,
  move: Move,
): Promise<void> {
  if (
    move.objectId == null ||
    move.targetId == null ||
    move.actorId?.href !== move.objectId.href
  ) {
    return;
  }
  const object = await move.getObject();
  if (!isActor(object)) return;
  const obj = await persistAccount(
    db,
    object,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (obj == null) return;
  const target = await move.getTarget();
  if (
    !isActor(target) ||
    target.aliasIds.every((a) => a.href !== object.id?.href)
  ) {
    return;
  }
  const tgt = await persistAccount(
    db,
    target,
    ctx.origin,
    getPersistOptions(ctx),
  );
  if (tgt == null) return;
  const followers = await db.query.follows.findMany({
    with: { follower: { with: { owner: true } } },
    where: { followingId: { eq: obj.id } },
  });
  for (const follower of followers) {
    if (follower.follower.owner == null) continue;
    const result = await db
      .insert(follows)
      .values({
        iri: new URL(`#follows/${crypto.randomUUID()}`, follower.follower.iri)
          .href,
        followingId: tgt.id,
        followerId: follower.followerId,
        shares: follower.shares,
        notify: follower.notify,
        languages: follower.languages,
        approved: tgt.owner == null || tgt.protected ? null : new Date(),
      })
      .onConflictDoNothing()
      .returning();
    if (tgt.owner != null || result.length < 1) continue;
    await ctx.sendActivity(
      { username: follower.follower.owner.handle },
      target,
      new Follow({
        id: new URL(result[0].iri),
        actor: new URL(follower.follower.iri),
        object: new URL(tgt.iri),
      }),
      { excludeBaseUris: [new URL(ctx.origin)] },
    );
  }
}
