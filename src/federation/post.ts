import type { Context } from "@fedify/fedify";
import { quoteInteraction } from "@fedify/interaction-controls";
import * as vocab from "@fedify/vocab";
import {
  type Announce,
  Article,
  ChatMessage,
  Collection,
  Create,
  Delete,
  Document,
  Emoji,
  Hashtag,
  Image,
  InteractionPolicy,
  InteractionRule,
  isActor,
  LanguageString,
  Link,
  lookupObject,
  Note,
  Question,
  type Recipient,
  Source,
  Tombstone,
  Update,
  Video,
} from "@fedify/vocab";
import { FetchError } from "@fedify/vocab-runtime";
import { getLogger } from "@logtape/logtape";
import { and, count, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { escape } from "es-toolkit";
import { isSSRFSafeURL } from "ssrfcheck";

import type { DatabaseLike } from "../db";
import { extractPreviewLink } from "../html";
import { makeVideoScreenshot, type Thumbnail, uploadThumbnail } from "../media";
import { orderMedia } from "../media-order";
import { REMOTE_MEDIA_THUMBNAILS } from "../media-proxy";
import { createNotification } from "../notification";
import { enqueuePollNotification } from "../poll-notification-tasks";
import { fetchPreviewCard } from "../previewcard";
import {
  type Account,
  type AccountOwner,
  accountOwners,
  likes,
  media,
  type Medium,
  type Mention,
  mentions,
  type NewMedium,
  type NewPost,
  type Poll,
  type PollOption,
  pollOptions,
  polls,
  type PollVote,
  pollVotes,
  type Post,
  posts,
  type QuoteApprovalPolicy,
} from "../schema";
import { type Uuid, uuidv7 } from "../uuid";
import {
  persistAccount,
  persistAccountByIri,
  type PersistAccountOptions,
} from "./account";
import { fetchRemoteAttachment } from "./attachment";
import { toDate, toTemporalInstant } from "./date";
import { toEmoji } from "./emoji";
import { federation } from "./federation";
import {
  createQuoteTargetSubject,
  getQuoteAuthorizationIri,
  verifyQuoteAuthorization,
} from "./quote";
import { persistRemoteEmojiReactions } from "./reactions";
import { enqueueRemoteReplyScrape } from "./replies";
import { appendPostToTimelines, refreshPostInTimelines } from "./timeline";

const logger = getLogger(["hollo", "federation", "post"]);

export type ASPost = Article | Note | Question | ChatMessage;

const EMOJI_REACTIONS_COLLECTION = "emojiReactions";
const REPLIES_COLLECTION = "replies";

const HREF_ATTRIBUTE_REGEXP =
  /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu;
const CLASS_ATTRIBUTE_REGEXP =
  /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu;

export type PersistedSharingPost = Post & {
  account: Account & { owner: AccountOwner | null };
  sharing:
    | (Post & { account: Account & { owner: AccountOwner | null } })
    | null;
  isNew: boolean;
};

export function isPost(object?: vocab.Object | Link | null): object is ASPost {
  return (
    object instanceof Article ||
    object instanceof Note ||
    object instanceof Question ||
    object instanceof ChatMessage
  );
}

function getEmojiReactionsUri(
  post: Post & { account: Account & { owner: AccountOwner | null } },
  ctx: Context<unknown>,
): URL | null {
  if (
    post.type !== "Note" &&
    post.type !== "Question" &&
    post.type !== "Article"
  ) {
    return null;
  }
  if (post.account.owner == null) return null;
  if (typeof ctx.getCollectionUri === "function") {
    return ctx.getCollectionUri(EMOJI_REACTIONS_COLLECTION, {
      username: post.account.owner.handle,
      id: post.id,
    });
  }
  return new URL(
    `/@${post.account.owner.handle}/${post.id}/reactions`,
    post.iri,
  );
}

function getRepliesUri(
  post: Post & { account: Account & { owner: AccountOwner | null } },
  ctx: Context<unknown>,
): URL | null {
  if (
    post.type !== "Note" &&
    post.type !== "Question" &&
    post.type !== "Article"
  ) {
    return null;
  }
  if (post.account.owner == null) return null;
  if (typeof ctx.getCollectionUri === "function") {
    return ctx.getCollectionUri(REPLIES_COLLECTION, {
      username: post.account.owner.handle,
      id: post.id,
    });
  }
  return new URL(`/@${post.account.owner.handle}/${post.id}/replies`, post.iri);
}

function getQuoteApprovalPolicy(
  object: ASPost,
  account: Account,
): QuoteApprovalPolicy | null {
  const canQuote = object.interactionPolicy?.canQuote;
  if (canQuote == null) return null;
  const automaticApprovals = canQuote.automaticApprovals;
  if (automaticApprovals.length < 1) return "nobody";
  if (
    automaticApprovals.some((url) => url.href === vocab.PUBLIC_COLLECTION.href)
  ) {
    return "public";
  }
  if (
    account.followersUrl != null &&
    automaticApprovals.some((url) => url.href === account.followersUrl)
  ) {
    return "followers";
  }
  return "nobody";
}

// Mastodon and Hollo send both `content` and `contentMap`, so after JSON-LD
// expansion the singular `content` accessor returns the plain string rather
// than the LanguageString; search all values instead.  Values tagged `und`
// (e.g., from a context-level default `@language`) are skipped, and recent
// engines report `undefined` instead of `"und"` as their language.  Titles
// (`name`) are consulted last, and only when the post stores one:
function getLanguage(object: ASPost, includeNames: boolean): string | null {
  for (const value of [
    ...object.contents,
    ...object.summaries,
    ...(includeNames ? object.names : []),
  ]) {
    if (!(value instanceof LanguageString)) continue;
    const language = value.locale.language;
    if (language == null || language === "und") continue;
    return value.locale.toString();
  }
  return null;
}

async function getVerifiedQuoteAuthorizationIri(
  object: ASPost,
  baseUrl: URL | string,
  quoteTargetIri: string | null,
  quoteTargetAccountIri: string | null,
  options: PersistAccountOptions,
): Promise<string | null> {
  const authorizationId = object.quoteAuthorizationId;
  if (
    authorizationId == null ||
    quoteTargetIri == null ||
    quoteTargetAccountIri == null ||
    object.id == null
  ) {
    return null;
  }
  // Only the authorization IRI is used: an embedded body is never trusted,
  // so the helper dereferences it and checks its origin against the author.
  const verification = await verifyQuoteAuthorization(
    federation.createContext(new URL(baseUrl), undefined),
    {
      authorizationId,
      quoteIri: object.id.href,
      targetIri: quoteTargetIri,
      targetAuthorIri: quoteTargetAccountIri,
      documentLoader: options.documentLoader,
    },
  );
  return verification.verified ? verification.authorizationIri : null;
}

type PersistedPost = Post & {
  account: Account & { owner: AccountOwner | null };
  mentions: Mention[];
};

export function getNonBlankPostContent(object: ASPost) {
  return object.contents.find((content) => content.toString().trim() !== "");
}

async function getOptionalReplyTarget(
  object: ASPost,
  parentIri: string,
  loader: vocab.DocumentLoader,
  options: PersistAccountOptions,
) {
  let unavailable: FetchError | undefined;
  try {
    return await object.getReplyTarget({
      ...options,
      documentLoader: async (url, loaderOptions) => {
        try {
          return await loader(url, loaderOptions);
        } catch (error) {
          if (
            url === parentIri &&
            error instanceof FetchError &&
            error.response != null &&
            [401, 403, 404, 410].includes(error.response.status)
          ) {
            unavailable = error;
          }
          throw error;
        }
      },
    });
  } catch (error) {
    if (unavailable != null && error === unavailable) return null;
    throw error;
  }
}

export async function persistPost(
  db: DatabaseLike,
  object: ASPost,
  baseUrl: URL | string,
  options: PersistAccountOptions & {
    account?: Account & { owner: AccountOwner | null };
    enqueueRemoteReplies?: boolean;
    fetchEmojiReactions?: boolean;
    fetchReplyTarget?: boolean;
    postAncestry?: ReadonlySet<string>;
    replyTarget?: Post;
    persistPrepared?: (
      write: (db: DatabaseLike) => Promise<PersistedPost | null>,
    ) => Promise<PersistedPost | null>;
    replyTargetFailure?: "direct-inbox" | "inbox-ancestor";
  } = {},
): Promise<
  | (Post & {
      account: Account & { owner: AccountOwner | null };
      mentions: Mention[];
    })
  | null
> {
  if (object.id == null) return null;
  const postIri = object.id.href;
  const existingPost = await db.query.posts.findFirst({
    with: { account: { with: { owner: true } }, mentions: true },
    where: { iri: { eq: object.id.href } },
  });
  if (options.skipUpdate && existingPost != null) return existingPost;
  if (existingPost != null && existingPost.account.owner != null) {
    return existingPost;
  }
  if (options.postAncestry?.has(object.id.href)) return existingPost ?? null;
  options = {
    ...options,
    postAncestry: new Set([...(options.postAncestry ?? []), object.id.href]),
  };
  const publishedRaw = toDate(object.published);
  const updatedRaw = toDate(object.updated);
  const now = Date.now();
  const twelveHoursMs = 12 * 60 * 60 * 1000;
  if (
    (publishedRaw != null && +publishedRaw > now + twelveHoursMs) ||
    (updatedRaw != null && +updatedRaw > now + twelveHoursMs)
  ) {
    logger.debug(
      "Ignoring post {iri} with a timestamp too far in the future: " +
        "published={published}, updated={updated}",
      { iri: object.id.href, published: publishedRaw, updated: updatedRaw },
    );
    return null;
  }
  const { replyTargetFailure, ...lookupOptions } = options;
  const actor = await object.getAttribution(options);
  logger.debug("Fetched actor: {actor}", { actor });
  if (!isActor(actor)) return null;
  const account =
    options?.account != null && options.account.iri === actor.id?.href
      ? options.account
      : await persistAccount(db, actor, baseUrl, {
          ...lookupOptions,
          skipUpdate: true,
        });
  logger.debug("Persisted account: {account}", { account });
  if (account == null) return null;
  const to = new Set(object.toIds.map((url) => url.href));
  const cc = new Set(object.ccIds.map((url) => url.href));
  const visibility = to.has(vocab.PUBLIC_COLLECTION.href)
    ? "public"
    : cc.has(vocab.PUBLIC_COLLECTION.href)
      ? "unlisted"
      : account.followersUrl != null && to.has(account.followersUrl)
        ? "private"
        : "direct";
  const tolerateMissingParent =
    replyTargetFailure === "inbox-ancestor" ||
    (replyTargetFailure === "direct-inbox" && visibility === "direct");
  const declaredParentIri = object.replyTargetId?.href ?? null;
  let replyTargetObj: Post | null = null;
  if (declaredParentIri != null) {
    if (options.replyTarget?.iri === declaredParentIri) {
      replyTargetObj = options.replyTarget;
    } else {
      replyTargetObj =
        (await db.query.posts.findFirst({
          where: { iri: { eq: declaredParentIri } },
        })) ?? null;
      if (replyTargetObj == null && options.fetchReplyTarget !== false) {
        const replyTarget =
          tolerateMissingParent && options.documentLoader != null
            ? await getOptionalReplyTarget(
                object,
                declaredParentIri,
                options.documentLoader,
                options,
              )
            : await object.getReplyTarget(options);
        if (isPost(replyTarget)) {
          replyTargetObj = await persistPost(db, replyTarget, baseUrl, {
            ...options,
            replyTargetFailure: tolerateMissingParent
              ? "inbox-ancestor"
              : undefined,
            skipUpdate: true,
          });
        }
      }
    }
  }
  const tags: Record<string, string> = {};
  const emojis: Record<string, string> = {};
  const mentionedAccounts = new Map<Uuid, Account>();
  const previewLinkExclusions = new Set<string>();
  let objectLink: URL | null = null; // FEP-e232
  for await (const tag of object.getTags(options)) {
    if (tag instanceof Hashtag && tag.name != null && tag.href != null) {
      tags[tag.name.toString()] = tag.href.href;
    } else if (tag instanceof Emoji && tag.name != null) {
      const icon = await tag.getIcon();
      if (icon?.url == null) continue;
      let href: string;
      if (icon.url instanceof Link) {
        if (icon.url.href == null) continue;
        href = icon.url.href.href;
      } else href = icon.url.href;
      emojis[tag.name.toString()] = href;
    } else if (tag instanceof vocab.Mention && tag.href != null) {
      previewLinkExclusions.add(tag.href.href);
      if (tag.name == null) continue;
      const account = await persistAccountByIri(
        db,
        tag.href.href,
        baseUrl,
        lookupOptions,
      );
      if (account == null) continue;
      mentionedAccounts.set(account.id, account);
      // Some servers, including NodeBB, put plain profile links in content
      // HTML and carry the real mention semantics only in ActivityStreams tags.
      previewLinkExclusions.add(account.iri);
      if (account.url != null) previewLinkExclusions.add(account.url);
    } else if (
      objectLink == null &&
      tag instanceof Link &&
      (tag.mediaType === "application/activity+json" ||
        tag.mediaType?.match(
          /^application\/ld\+json\s*;\s*profile="https:\/\/www\.w3\.org\/ns\/activitystreams"/,
        )) &&
      tag.href != null
    ) {
      objectLink = tag.href;
    }
  }
  let quoteTargetId: Uuid | null = null;
  let quoteTargetIri: string | null = null;
  let quoteTargetAccountId: Uuid | null = null;
  let quoteTargetAccountIri: string | null = null;
  let localQuoteTarget:
    | (Post & { account: Account & { owner: AccountOwner | null } })
    | null = null;
  if (objectLink == null && object.quoteId != null) {
    objectLink = object.quoteId;
  }
  if (objectLink == null && object.quoteUrl != null) {
    objectLink = object.quoteUrl;
  }
  if (objectLink != null) {
    quoteTargetIri = objectLink.href;
    const found = await db.query.posts.findFirst({
      where: { iri: { eq: objectLink.href } },
      with: { account: { with: { owner: true } } },
    });
    if (found != null) {
      quoteTargetId = found.id;
      quoteTargetAccountId = found.accountId;
      quoteTargetAccountIri = found.account.iri;
      if (found.account.owner != null && found.sharingId == null) {
        localQuoteTarget = found;
      }
      logger.debug("The quote target is already persisted: {quoteTargetId}", {
        quoteTargetId,
      });
    } else {
      logger.debug("Persisting the quote target...");
      const quoteTarget =
        options.objectLoader == null
          ? await lookupObject(objectLink, options)
          : await options.objectLoader(objectLink);
      if (isPost(quoteTarget)) {
        const quoteTargetObj = await persistPost(db, quoteTarget, baseUrl, {
          ...options,
          replyTargetFailure: undefined,
          skipUpdate: true,
        });
        logger.debug("Persisted the quote target: {quoteTarget}", {
          quoteTarget: quoteTargetObj,
        });
        quoteTargetId = quoteTargetObj?.id ?? null;
        quoteTargetAccountId = quoteTargetObj?.accountId ?? null;
        quoteTargetAccountIri = quoteTargetObj?.account.iri ?? null;
      }
    }
  }
  const repliesIri = object.repliesId;
  const shares = await object.getShares(options);
  const likes = await object.getLikes(options);
  const content = getNonBlankPostContent(object) ?? object.content;
  const previewLink =
    content == null
      ? null
      : await extractPreviewLink(
          content.toString(),
          previewLinkExclusions,
          [
            object.id?.href,
            object.url instanceof Link
              ? object.url.href?.href
              : object.url?.href,
          ].filter((value): value is string => value != null),
        );
  const previewCard =
    previewLink == null ? null : await fetchPreviewCard(previewLink);
  const sameQuoteTarget =
    existingPost != null &&
    ((quoteTargetId != null && existingPost.quoteTargetId === quoteTargetId) ||
      (quoteTargetIri != null &&
        existingPost.quoteTargetIri === quoteTargetIri));
  const preserveRevokedQuote =
    sameQuoteTarget && existingPost?.quoteState === "revoked";
  const quoteAuthorizationIri = preserveRevokedQuote
    ? null
    : await getVerifiedQuoteAuthorizationIri(
        object,
        baseUrl,
        quoteTargetIri,
        quoteTargetAccountIri,
        options,
      );
  const preserveAcceptedQuote =
    sameQuoteTarget && existingPost?.quoteState === "accepted";
  let acceptImpoliteQuote = false;
  if (
    !preserveRevokedQuote &&
    !preserveAcceptedQuote &&
    quoteAuthorizationIri == null &&
    account.owner == null &&
    object.id.origin === new URL(account.iri).origin &&
    localQuoteTarget != null &&
    (localQuoteTarget.quoteApprovalPolicy ?? "public") === "public" &&
    (localQuoteTarget.visibility === "public" ||
      localQuoteTarget.visibility === "unlisted")
  ) {
    const block = await db.query.blocks.findFirst({
      where: {
        RAW: (blocks, { and, eq, or }) =>
          or(
            and(
              eq(blocks.accountId, localQuoteTarget.accountId),
              eq(blocks.blockedAccountId, account.id),
            ),
            and(
              eq(blocks.accountId, account.id),
              eq(blocks.blockedAccountId, localQuoteTarget.accountId),
            ),
          )!,
      },
    });
    if (block == null) {
      const ctx = federation.createContext(new URL(baseUrl), undefined);
      const decision = await quoteInteraction.evaluatePolicy(ctx, {
        subject: createQuoteTargetSubject(
          localQuoteTarget,
          getCanQuoteRule(localQuoteTarget, ctx),
        ),
        requester: new URL(account.iri),
      });
      acceptImpoliteQuote =
        decision.result === "automatic" && decision.reason.type === "public";
    }
  }
  const published = publishedRaw;
  const updated = updatedRaw ?? published ?? new Date();
  const postId =
    existingPost?.id ?? uuidv7(Math.max(0, +(published ?? updated)));
  const preservedQuoteAuthorizationIri = preserveRevokedQuote
    ? null
    : (quoteAuthorizationIri ??
      (preserveAcceptedQuote
        ? existingPost.quoteAuthorizationIri
        : acceptImpoliteQuote && localQuoteTarget != null
          ? getQuoteAuthorizationIri(localQuoteTarget, { id: postId })
          : null));
  // Only Articles carry a title; other types may use `name` for unrelated
  // purposes (e.g., poll options), so it is ignored for them:
  const name =
    object instanceof Article ? object.name?.toString().trim() || null : null;
  const values = {
    type:
      object instanceof Question
        ? "Question"
        : object instanceof Article
          ? "Article"
          : "Note",
    accountId: account.id,
    applicationId: null,
    sharingId: null,
    quoteTargetId,
    quoteTargetIri,
    quoteState: preserveRevokedQuote
      ? "revoked"
      : quoteTargetId == null
        ? null
        : quoteTargetAccountId === account.id ||
            quoteAuthorizationIri != null ||
            preserveAcceptedQuote ||
            acceptImpoliteQuote
          ? "accepted"
          : "unauthorized",
    quoteAuthorizationIri: preservedQuoteAuthorizationIri,
    visibility,
    name,
    summary: object.summary?.toString(),
    contentHtml: content?.toString(),
    language: getLanguage(object, name != null),
    previewCard,
    tags,
    emojis,
    sensitive: object.sensitive ?? false,
    quoteApprovalPolicy: getQuoteApprovalPolicy(object, account),
    url: object.url instanceof Link ? object.url.href?.href : object.url?.href,
    sharesCount: shares?.totalItems ?? 0,
    likesCount: likes?.totalItems ?? 0,
    published,
    updated,
  } as const;
  // Read moderation state from the conflicting row, not just the snapshot
  // above: an approval or revocation may arrive during remote fetches.
  const sameStoredTarget = sql`(
    (${quoteTargetId}::uuid IS NOT NULL AND ${posts.quoteTargetId} = ${quoteTargetId}::uuid)
    OR (${quoteTargetIri}::text IS NOT NULL AND ${posts.quoteTargetIri} = ${quoteTargetIri}::text)
  )`;
  const storedRevoked = sql`${sameStoredTarget} AND ${posts.quoteState} = 'revoked'`;
  const storedAccepted = sql`${sameStoredTarget} AND ${posts.quoteState} = 'accepted'`;
  const impoliteAuthorization =
    acceptImpoliteQuote && localQuoteTarget != null
      ? sql`${localQuoteTarget.iri + "/quote_authorizations/"}::text || ${posts.id}::text`
      : sql`NULL::text`;

  const persistValues = async (database: DatabaseLike) => {
    const parentId = replyTargetObj?.id ?? null;
    const [parent] =
      parentId == null
        ? []
        : await database
            .select({ id: posts.id, iri: posts.iri })
            .from(posts)
            .where(eq(posts.id, parentId))
            .for("key share");
    const postValues = {
      ...values,
      replyTargetId: tolerateMissingParent ? (parent?.id ?? null) : parentId,
      inReplyToIri: parent?.iri ?? declaredParentIri,
    };
    const insertPost = () =>
      database
        .insert(posts)
        .values({
          ...postValues,
          repliesCount: existingPost?.repliesCount ?? 0,
          id: postId,
          iri: postIri,
        })
        .onConflictDoNothing({ target: [posts.iri] })
        .returning({ id: posts.id });
    const [inserted] = await insertPost();
    const [previous] =
      inserted != null || options.skipUpdate
        ? []
        : await database
            .select({
              id: posts.id,
              replyTargetId: posts.replyTargetId,
              quoteTargetId: posts.quoteTargetId,
              quoteState: posts.quoteState,
            })
            .from(posts)
            .where(eq(posts.iri, postIri))
            .for("no key update");
    if (inserted == null && previous == null) {
      if (options.skipUpdate || (await insertPost()).length === 0) {
        return undefined;
      }
    } else if (previous != null) {
      // Preserve moderation decisions that arrived while remote objects loaded.
      await database
        .update(posts)
        .set({
          ...postValues,
          quoteState: sql`CASE
            WHEN ${storedRevoked} THEN 'revoked'::quote_state
            WHEN ${quoteTargetId}::uuid IS NULL THEN NULL
            WHEN ${storedAccepted} THEN 'accepted'::quote_state
            ELSE ${values.quoteState}::quote_state END`,
          quoteAuthorizationIri: sql`CASE
            WHEN ${storedRevoked} THEN NULL
            WHEN ${quoteAuthorizationIri}::text IS NOT NULL THEN ${quoteAuthorizationIri}::text
            WHEN ${storedAccepted} THEN ${posts.quoteAuthorizationIri}
            ELSE ${impoliteAuthorization} END`,
        })
        .where(eq(posts.id, previous.id));
      if (previous.replyTargetId !== postValues.replyTargetId) {
        const affected = [
          previous.replyTargetId,
          postValues.replyTargetId,
        ].filter((id) => id != null);
        const localParents = await database
          .select({ id: posts.id })
          .from(posts)
          .where(
            and(
              inArray(posts.id, affected),
              inArray(
                posts.accountId,
                database.select({ id: accountOwners.id }).from(accountOwners),
              ),
            ),
          )
          .orderBy(posts.id)
          .for("no key update");
        for (const parent of localParents)
          await updatePostStats(database, parent);
      }
    }
    const post = await database.query.posts.findFirst({
      where: { iri: { eq: postIri } },
    });

    if (post == null) return undefined;
    for (const targetId of new Set([
      previous?.quoteTargetId,
      post.quoteTargetId,
    ])) {
      if (targetId != null) await updatePostStats(database, { id: targetId });
    }
    if (
      localQuoteTarget?.account.owner != null &&
      post.quoteTargetId === localQuoteTarget.id &&
      post.quoteState === "accepted" &&
      account.id !== localQuoteTarget.accountId &&
      (previous?.quoteTargetId !== post.quoteTargetId ||
        (previous.quoteState != null && previous.quoteState !== "accepted"))
    ) {
      await createNotification(
        {
          accountOwnerId: localQuoteTarget.account.owner.id,
          type: "quote",
          actorAccountId: account.id,
          targetPostId: post.id,
        },
        database,
      );
    }
    return post;
  };
  // Ordinary inbox callers retain the post and quote notification if later
  // media transport fails. Only scrape callers require complete atomic items.
  const earlyPost =
    options.persistPrepared == null
      ? await db.transaction(persistValues)
      : undefined;
  if (options.persistPrepared == null && earlyPost == null) {
    if (!options.skipUpdate) return null;
    return (
      (await db.query.posts.findFirst({
        where: { iri: { eq: postIri } },
        with: { account: { with: { owner: true } }, mentions: true },
      })) ?? null
    );
  }

  const writeMentions = async (db: DatabaseLike, postId: Uuid) => {
    const mentionRows: Mention[] = [];
    await db.delete(mentions).where(eq(mentions.postId, postId));
    for (const account of mentionedAccounts.values()) {
      const result = await db
        .insert(mentions)
        .values({
          accountId: account.id,
          postId: postId,
        })
        .onConflictDoNothing({
          target: [mentions.accountId, mentions.postId],
        })
        .returning();
      mentionRows.push(...result);
    }
    await refreshPostInTimelines(db, postId, {
      allowMutedAuthor: existingPost != null,
    });
    return mentionRows;
  };
  const earlyMentionRows =
    earlyPost == null ? undefined : await writeMentions(db, earlyPost.id);

  // Resolve poll options and attachment transport before the write phase.
  // Scrape workers can then fence and commit complete items without holding
  // database locks while waiting for a remote server or a pacing slot.
  const choices: [string, number][] = [];
  let multiple = false;
  if (object instanceof Question) {
    for await (const option of object.getExclusiveOptions(options)) {
      if (option instanceof Note && option.name != null) {
        const replies = await option.getReplies(options);
        choices.push([option.name.toString(), replies?.totalItems ?? 0]);
      }
    }
    if (choices.length < 1) {
      for await (const option of object.getInclusiveOptions(options)) {
        if (option instanceof Note && option.name != null) {
          const replies = await option.getReplies(options);
          choices.push([option.name.toString(), replies?.totalItems ?? 0]);
        }
        multiple = true;
      }
    }
  }
  const preparedMedia: Omit<NewMedium, "postId">[] = [];
  let mediaPosition = 0;
  for await (const attachment of object.getAttachments(options)) {
    if (
      !(
        attachment instanceof Image ||
        attachment instanceof Video ||
        attachment instanceof Document
      )
    ) {
      continue;
    }
    const url =
      attachment.url instanceof Link
        ? attachment.url.href?.href
        : attachment.url?.href;
    if (url == null || !isSSRFSafeURL(url)) continue;
    const download = await fetchRemoteAttachment(
      url,
      attachment.mediaType,
      REMOTE_MEDIA_THUMBNAILS,
    ).catch(() => {
      logger.debug("Skipped media download for post {postId}", {
        postId: earlyPost?.id ?? postId,
      });
      return null;
    });
    if (download == null) continue;
    const { mediaType, bytes } = download;
    const id = uuidv7();
    const width = attachment.width ?? 512;
    const height = attachment.height ?? 512;
    let metadata: { width?: number; height?: number } = { width, height };
    let thumbnail: Thumbnail = {
      thumbnailUrl: url,
      thumbnailType: mediaType,
      thumbnailWidth: width,
      thumbnailHeight: height,
    };
    if (bytes != null) {
      try {
        const imageData = new Uint8Array(bytes);
        const imageBytes = mediaType.startsWith("video/")
          ? await makeVideoScreenshot(imageData)
          : imageData;
        const { default: sharp } = await import("sharp");
        const image = sharp(imageBytes);
        const imageMetadata = await image.metadata();
        thumbnail = await uploadThumbnail(id, image);
        metadata = imageMetadata;
      } catch {
        // Keep the original URL when a thumbnail cannot be produced.
      }
    }
    preparedMedia.push({
      id,
      position: mediaPosition,
      type: mediaType,
      url,
      description:
        attachment.summary?.toString() ?? attachment.name?.toString(),
      width: attachment.width ?? metadata.width!,
      height: attachment.height ?? metadata.height!,
      ...thumbnail,
    } satisfies Omit<NewMedium, "postId">);
    mediaPosition++;
  }

  const writePrepared = async (
    db: DatabaseLike,
  ): Promise<PersistedPost | null> => {
    let post = earlyPost ?? (await db.transaction(persistValues));
    if (post == null) {
      if (!options.skipUpdate) return null;
      return (
        (await db.query.posts.findFirst({
          where: { iri: { eq: postIri } },
          with: { account: { with: { owner: true } }, mentions: true },
        })) ?? null
      );
    }
    if (
      options.fetchEmojiReactions !== false &&
      account.owner == null &&
      (object instanceof Note ||
        object instanceof Question ||
        object instanceof Article)
    ) {
      const emojiReactions = await object.getEmojiReactions({
        ...options,
        crossOrigin: "trust",
        suppressError: true,
      });
      if (emojiReactions != null) {
        await persistRemoteEmojiReactions(
          db,
          emojiReactions,
          {
            ...post,
            account,
          },
          baseUrl,
          options,
        );
      }
    }
    let rescheduledPollId: Uuid | undefined;
    if (object instanceof Question) {
      if (choices.length > 0 && object.endTime != null) {
        if (post.pollId == null) {
          const [poll] = await db
            .insert(polls)
            .values({
              id: uuidv7(),
              multiple,
              votersCount: object.voters ?? 0,
              expires: toDate(object.endTime),
            })
            .returning();
          await db.insert(pollOptions).values(
            choices.map(([title, votesCount], index) => ({
              pollId: poll.id,
              index,
              title,
              votesCount,
            })),
          );
          await db
            .update(posts)
            .set({ pollId: poll.id })
            .where(eq(posts.id, post.id));
        } else {
          const previousPoll = await db.query.polls.findFirst({
            where: { id: { eq: post.pollId } },
          });
          const [poll] = await db
            .update(polls)
            .set({
              multiple,
              votersCount: object.voters ?? 0,
              expires: toDate(object.endTime),
            })
            .where(eq(polls.id, post.pollId))
            .returning();
          if (previousPoll == null || +previousPoll.expires !== +poll.expires) {
            rescheduledPollId = poll.id;
          }
          for (let index = 0; index < choices.length; index++) {
            const [title, votesCount] = choices[index];
            await db
              .insert(pollOptions)
              .values({ pollId: poll.id, index, title, votesCount })
              .onConflictDoUpdate({
                target: [pollOptions.pollId, pollOptions.index],
                set: { title, votesCount },
                setWhere: and(
                  eq(pollOptions.pollId, poll.id),
                  eq(pollOptions.index, index),
                ),
              });
          }
          await db
            .delete(pollOptions)
            .where(
              and(
                eq(pollOptions.pollId, post.pollId),
                gte(pollOptions.index, choices.length),
              ),
            );
        }
      }
    }
    const mentionRows = earlyMentionRows ?? (await writeMentions(db, post.id));
    await db.delete(media).where(eq(media.postId, post.id));
    for (const medium of preparedMedia) {
      await db.insert(media).values({ ...medium, postId: post.id });
    }
    post = await db.query.posts.findFirst({
      where: { iri: { eq: postIri } },
      with: { account: true, media: true },
    });
    if (post == null) return null;
    if (
      options.enqueueRemoteReplies !== false &&
      account.owner == null &&
      (repliesIri != null || object.contextIds[0] != null)
    ) {
      await enqueueRemoteReplyScrape(db, {
        baseUrl,
        post,
        repliesIri,
        contextIri: object.contextIds[0],
      });
    }
    if (rescheduledPollId != null) {
      await enqueuePollNotification(db, rescheduledPollId, baseUrl);
    }
    return { ...post, account, mentions: mentionRows };
  };
  return options.persistPrepared == null
    ? await writePrepared(db)
    : await options.persistPrepared(writePrepared);
}

export async function persistSharingPost(
  db: DatabaseLike,
  announce: Announce,
  object: ASPost,
  baseUrl: URL | string,
  options: PersistAccountOptions & {
    account?: Account & { owner: AccountOwner | null };
  } = {},
): Promise<PersistedSharingPost | null> {
  if (announce.id == null) return null;
  const existingPost = await db.query.posts.findFirst({
    with: {
      account: { with: { owner: true } },
      sharing: { with: { account: { with: { owner: true } } } },
    },
    where: { iri: { eq: announce.id.href } },
  });
  if (existingPost != null) return { ...existingPost, isNew: false };
  const actor = await announce.getActor(options);
  if (actor == null) return null;
  // The embedded object inside an Announce is attacker-controlled. To
  // avoid first-materializing a forged post under another actor's
  // authority we trust the embedded body only when the row is already
  // known locally (persistPost's `skipUpdate` keeps the canonical
  // version) or when the to-be-inserted object satisfies both:
  //
  //   - if the announcer and the object's origin differ, the object
  //     must be fetched from its canonical URL, and
  //   - the object's `id` must share an origin with its
  //     `attributedTo`, so the post cannot masquerade as content by an
  //     actor on a different instance.
  let canonicalObject: ASPost = object;
  if (object.id == null || announce.actorId == null) return null;
  const known = await db.query.posts.findFirst({
    where: { iri: { eq: object.id.href } },
  });
  if (known == null) {
    if (object.id.origin !== announce.actorId.origin) {
      const fetched = await lookupObject(object.id, options);
      if (!isPost(fetched)) return null;
      canonicalObject = fetched;
    }
    const canonId = canonicalObject.id;
    const canonAttrId = canonicalObject.attributionId;
    if (
      canonId == null ||
      canonAttrId == null ||
      canonId.origin !== canonAttrId.origin
    ) {
      return null;
    }
  }
  const account =
    options.account?.iri != null && options.account.iri === actor.id?.href
      ? options.account
      : await persistAccount(db, actor, baseUrl, {
          ...options,
          skipUpdate: true,
        });
  if (account == null) return null;
  const originalPost = await persistPost(db, canonicalObject, baseUrl, {
    ...options,
    skipUpdate: true,
  });
  if (originalPost == null) return null;
  const existingSharingPost = await db.query.posts.findFirst({
    with: {
      account: { with: { owner: true } },
      sharing: { with: { account: { with: { owner: true } } } },
    },
    where: {
      RAW: (posts, { and, eq }) =>
        and(
          eq(posts.accountId, account.id),
          eq(posts.sharingId, originalPost.id),
        )!,
    },
  });
  if (existingSharingPost != null) {
    return { ...existingSharingPost, isNew: false };
  }
  const id = uuidv7();
  const updated = new Date();
  const result = await db
    .insert(posts)
    .values({
      ...originalPost,
      id,
      iri: announce.id.href,
      accountId: account.id,
      applicationId: null,
      replyTargetId: null,
      inReplyToIri: null,
      sharingId: originalPost.id,
      quoteTargetId: null,
      pollId: null,
      visibility: announce.toIds
        .map((iri) => iri.href)
        .includes(vocab.PUBLIC_COLLECTION.href)
        ? "public"
        : announce.ccIds
              .map((iri) => iri.href)
              .includes(vocab.PUBLIC_COLLECTION.href)
          ? "unlisted"
          : "private",
      url: originalPost.url,
      published: toDate(announce.published) ?? updated,
      updated,
    } satisfies NewPost)
    .onConflictDoNothing({
      target: [posts.accountId, posts.sharingId],
    })
    .returning();
  if (result[0] == null) {
    const conflictedPost = await db.query.posts.findFirst({
      with: {
        account: { with: { owner: true } },
        sharing: { with: { account: { with: { owner: true } } } },
      },
      where: {
        RAW: (posts, { and, eq }) =>
          and(
            eq(posts.accountId, account.id),
            eq(posts.sharingId, originalPost.id),
          )!,
      },
    });
    return conflictedPost == null ? null : { ...conflictedPost, isNew: false };
  }
  await db
    .update(posts)
    .set({ sharesCount: sql`coalesce(${posts.sharesCount}, 0) + 1` })
    .where(eq(posts.id, originalPost.id));
  await appendPostToTimelines(db, {
    ...result[0],
    sharing: originalPost,
    mentions: [],
    replyTarget: null,
  });
  return { ...result[0], account, sharing: originalPost, isNew: true };
}

export async function persistPollVote(
  db: DatabaseLike,
  object: Note,
  baseUrl: URL | string,
  options: PersistAccountOptions & {
    account?: Account;
  } = {},
): Promise<PollVote | null> {
  if (
    object.replyTargetId == null ||
    object.attributionId == null ||
    object.name == null
  ) {
    return null;
  }
  const replyTargetId = object.replyTargetId;
  const post = await db.query.posts.findFirst({
    with: {
      poll: { with: { options: { orderBy: { index: "asc" } } } },
    },
    where: {
      RAW: (posts, { and, eq, isNotNull }) =>
        and(
          eq(posts.iri, replyTargetId.href),
          eq(posts.type, "Question"),
          isNotNull(posts.pollId),
        )!,
    },
  });
  if (post == null) return null;
  const poll = post.poll;
  if (poll == null) return null;
  const optionTitle = object.name.toString();
  const option = poll.options.find(
    (candidate) => candidate.title === optionTitle,
  );
  if (option == null) return null;
  const voter = await persistAccountByIri(
    db,
    object.attributionId.href,
    baseUrl,
    options,
  );
  if (voter == null) return null;
  if (!poll.multiple) {
    const deleted = await db
      .delete(pollVotes)
      .where(
        and(eq(pollVotes.accountId, voter.id), eq(pollVotes.pollId, poll.id)),
      )
      .returning();
    for (const vote of deleted) {
      await db
        .update(pollOptions)
        .set({
          votesCount: sql`${pollOptions.votesCount} - 1`,
        })
        .where(
          and(
            eq(pollOptions.pollId, poll.id),
            eq(pollOptions.index, vote.optionIndex),
          ),
        );
    }
    if (deleted.length > 0) {
      await db
        .update(polls)
        .set({
          votersCount: sql`${polls.votersCount} - 1`,
        })
        .where(eq(polls.id, poll.id));
    }
  }
  const votes = await db
    .insert(pollVotes)
    .values({
      accountId: voter.id,
      pollId: poll.id,
      optionIndex: option.index,
    })
    .returning();
  if (votes.length < 1) return null;
  await db
    .update(pollOptions)
    .set({
      votesCount: sql`${pollOptions.votesCount} + 1`,
    })
    .where(
      and(
        eq(pollOptions.pollId, poll.id),
        eq(pollOptions.index, votes[0].optionIndex),
      ),
    );
  await db
    .update(polls)
    .set({
      votersCount: sql`${polls.votersCount} + 1`,
    })
    .where(eq(polls.id, poll.id));
  return votes[0];
}

export async function updatePostStats(
  db: DatabaseLike,
  { id }: { id: Uuid },
): Promise<void> {
  const repliesCount = db
    .select({ cnt: count() })
    .from(posts)
    .where(eq(posts.replyTargetId, id));
  const sharesCount = db
    .select({ cnt: count() })
    .from(posts)
    .where(eq(posts.sharingId, id));
  const likesCount = db
    .select({ cnt: count() })
    .from(likes)
    .where(eq(likes.postId, id));
  const quotesCount = db
    .select({ cnt: count() })
    .from(posts)
    .where(
      and(
        eq(posts.quoteTargetId, id),
        or(eq(posts.quoteState, "accepted"), isNull(posts.quoteState)),
      ),
    );
  await db
    .update(posts)
    .set({
      repliesCount: sql`${repliesCount}`,
      sharesCount: sql`${sharesCount}`,
      likesCount: sql`${likesCount}`,
      quotesCount: sql`${quotesCount}`,
    })
    .where(
      and(
        eq(posts.id, id),
        inArray(
          posts.accountId,
          db.select({ id: accountOwners.id }).from(accountOwners),
        ),
      ),
    );
}

export function toObject(
  post: Post & {
    account: Account & { owner: AccountOwner | null };
    replyTarget: Post | null;
    quoteTarget: Post | null;
    media: Medium[];
    poll: (Poll & { options: PollOption[] }) | null;
    mentions: (Mention & { account: Account })[];
  },
  ctx: Context<unknown>,
  opts: { includeInactiveQuoteTarget?: boolean } = {},
): ASPost {
  const cls =
    post.type === "Question"
      ? Question
      : post.type === "Article"
        ? Article
        : Note;
  const options =
    post.poll == null
      ? []
      : post.poll.options
          .toSorted((a, b) => (a.index < b.index ? -1 : 1))
          .map(
            (o) =>
              new Note({
                name: o.title,
                replies: new Collection({ totalItems: o.votesCount }),
              }),
          );
  const shouldPublishQuoteTarget =
    opts.includeInactiveQuoteTarget ||
    post.quoteState == null ||
    post.quoteState === "accepted";
  const quoteTarget = shouldPublishQuoteTarget ? post.quoteTarget : null;
  const contentHtml = addQuoteInlineFallback(post.contentHtml, quoteTarget);
  const quoteTargetIri = post.quoteTargetIri ?? post.quoteTarget?.iri;
  // An explicit public policy permits speculative legacy display, but is
  // not an authorization: structured quotes and fallback stay gated above.
  const shouldPublishQuoteUrl =
    shouldPublishQuoteTarget ||
    (post.quoteState === "pending" &&
      post.quoteTarget?.quoteApprovalPolicy === "public" &&
      (post.quoteTarget.visibility === "public" ||
        post.quoteTarget.visibility === "unlisted"));
  return new cls({
    id: new URL(post.iri),
    attribution: new URL(post.account.iri),
    tos: [
      // For public posts, include PUBLIC_COLLECTION
      // For private posts, include followers collection
      // For direct messages, don't include any collections
      ...(post.visibility === "public"
        ? [vocab.PUBLIC_COLLECTION]
        : post.visibility === "private" && post.account.owner != null
          ? [ctx.getFollowersUri(post.account.owner.handle)]
          : []),
      // Always include mentioned users in the to field
      ...post.mentions.map((m) => new URL(m.account.iri)),
    ],
    // For unlisted posts, include PUBLIC_COLLECTION in cc
    // For all other visibilities, cc is null
    cc: post.visibility === "unlisted" ? vocab.PUBLIC_COLLECTION : null,
    // The title's own language is not stored, so it is not tagged with
    // the post's language to avoid producing an incorrect nameMap:
    name: post.type === "Article" ? post.name : null,
    summaries:
      post.summary == null
        ? []
        : post.language == null
          ? [post.summary]
          : [post.summary, new LanguageString(post.summary, post.language)],
    contents:
      contentHtml == null
        ? []
        : post.language == null
          ? [contentHtml]
          : [contentHtml, new LanguageString(contentHtml, post.language)],
    source:
      post.content == null
        ? null
        : new Source({
            content: post.content,
            mediaType: "text/markdown",
          }),
    sensitive: post.sensitive,
    tags: [
      ...post.mentions.map(
        (m) =>
          new vocab.Mention({
            href: new URL(m.account.iri),
            name: m.account.handle,
          }),
      ),
      ...Object.entries(post.tags).map(
        ([name, url]) =>
          new Hashtag({
            name,
            href: new URL(url),
          }),
      ),
      ...Object.entries(post.emojis).map(([shortcode, url]) =>
        toEmoji(ctx, { shortcode, url }),
      ),
      ...(quoteTarget == null
        ? []
        : [
            new Link({
              mediaType:
                'application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
              href: new URL(quoteTarget.iri),
              name:
                quoteTarget.url != null &&
                post.content?.includes(quoteTarget.url)
                  ? quoteTarget.url
                  : quoteTarget.iri,
            }),
          ]),
    ],
    replyTarget:
      post.replyTarget == null ? null : new URL(post.replyTarget.iri),
    replies: getRepliesUri(post, ctx),
    shares:
      post.sharesCount == null
        ? null
        : new Collection({
            id: new URL("#shares", post.iri),
            totalItems: post.sharesCount,
          }),
    likes:
      post.likesCount == null
        ? null
        : new Collection({
            id: new URL("#likes", post.iri),
            totalItems: post.likesCount,
          }),
    emojiReactions: getEmojiReactionsUri(post, ctx),
    attachments: orderMedia(post.media).map((medium) =>
      medium.type.startsWith("video/")
        ? new Video({
            mediaType: medium.type,
            url: new URL(medium.url),
            name: medium.description,
            summary: medium.description,
            width: medium.width,
            height: medium.height,
          })
        : new Image({
            mediaType: medium.type,
            url: new URL(medium.url),
            name: medium.description,
            summary: medium.description,
            width: medium.width,
            height: medium.height,
          }),
    ),
    quote:
      shouldPublishQuoteTarget && quoteTargetIri != null
        ? new URL(quoteTargetIri)
        : null,
    quoteUrl:
      shouldPublishQuoteUrl && quoteTargetIri != null
        ? new URL(quoteTargetIri)
        : null,
    quoteAuthorization:
      post.quoteAuthorizationIri == null
        ? null
        : new URL(post.quoteAuthorizationIri),
    interactionPolicy: new InteractionPolicy({
      canQuote: getCanQuoteRule(post, ctx),
    }),
    published: toTemporalInstant(post.published),
    url: post.url ? new URL(post.url) : null,
    updated: toTemporalInstant(
      post.published == null
        ? post.updated
        : +post.updated === +post.published
          ? null
          : post.updated,
    ),
    exclusiveOptions: post.poll == null || post.poll.multiple ? [] : options,
    inclusiveOptions: post.poll == null || !post.poll.multiple ? [] : options,
    voters: post.poll == null ? null : post.poll.votersCount,
    endTime: post.poll == null ? null : toTemporalInstant(post.poll.expires),
    closed:
      post.poll == null || post.poll.expires > new Date()
        ? null
        : toTemporalInstant(post.poll.expires),
  });
}

export function getCanQuoteRule(
  post: Post & { account: Account & { owner: AccountOwner | null } },
  ctx: Context<unknown>,
): InteractionRule {
  const policy =
    post.visibility === "direct" || post.visibility === "private"
      ? "nobody"
      : (post.quoteApprovalPolicy ?? "public");
  if (policy === "public") {
    return new InteractionRule({
      automaticApproval: vocab.PUBLIC_COLLECTION,
    });
  }
  if (policy === "followers" && post.account.owner != null) {
    return new InteractionRule({
      automaticApproval: ctx.getFollowersUri(post.account.owner.handle),
    });
  }
  return new InteractionRule({
    automaticApproval: new URL(post.account.iri),
  });
}

function addQuoteInlineFallback(
  contentHtml: string | null,
  quoteTarget: Post | null,
): string | null {
  if (quoteTarget == null) return contentHtml;

  const quoteUrl = quoteTarget.url ?? quoteTarget.iri;
  const quoteInline =
    `<p class="quote-inline">RE: ` +
    `<a href="${escape(quoteUrl)}">${escape(quoteUrl)}</a></p>`;
  if (contentHtml == null || contentHtml === "") return quoteInline;
  if (contentHasQuoteInlineClass(contentHtml)) return contentHtml;
  if (contentLinksQuoteTarget(contentHtml, quoteTarget)) return contentHtml;
  return `${contentHtml}${quoteInline}`;
}

function contentHasQuoteInlineClass(contentHtml: string): boolean {
  return [...contentHtml.matchAll(CLASS_ATTRIBUTE_REGEXP)].some((match) =>
    decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? "")
      .split(/\s+/)
      .includes("quote-inline"),
  );
}

function contentLinksQuoteTarget(
  contentHtml: string,
  quoteTarget: Post,
): boolean {
  const targets = [quoteTarget.url, quoteTarget.iri]
    .filter((url) => url != null)
    .map(toComparableUrl);
  const links = [...contentHtml.matchAll(HREF_ATTRIBUTE_REGEXP)].map((match) =>
    toComparableUrl(decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? "")),
  );
  return links.some((link) => targets.includes(link));
}

function toComparableUrl(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

function decodeHtmlEntities(value: string): string {
  return value.replaceAll(
    /&(?:#(\d+)|#x([\da-f]+)|amp|lt|gt|quot|apos);/gi,
    (entity, decimal: string | undefined, hexadecimal: string | undefined) => {
      const codePoint =
        decimal == null
          ? hexadecimal == null
            ? null
            : Number.parseInt(hexadecimal, 16)
          : Number.parseInt(decimal, 10);
      if (codePoint != null) {
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return entity;
        }
      }

      switch (entity.toLowerCase()) {
        case "&amp;":
          return "&";
        case "&lt;":
          return "<";
        case "&gt;":
          return ">";
        case "&quot;":
          return '"';
        case "&apos;":
          return "'";
        default:
          return entity;
      }
    },
  );
}

export function toCreate(
  post: Post & {
    account: Account & { owner: AccountOwner | null };
    replyTarget: Post | null;
    quoteTarget: Post | null;
    media: Medium[];
    poll: (Poll & { options: PollOption[] }) | null;
    mentions: (Mention & { account: Account })[];
  },
  ctx: Context<unknown>,
): Create {
  const object = toObject(post, ctx);
  return new Create({
    id: new URL("#create", object.id!),
    actor: object.attributionId,
    tos: object.toIds,
    ccs: object.ccIds,
    object,
    published: object.published,
  });
}

export function toUpdate(
  post: Post & {
    account: Account & { owner: AccountOwner | null };
    replyTarget: Post | null;
    quoteTarget: Post | null;
    media: Medium[];
    poll: (Poll & { options: PollOption[] }) | null;
    mentions: (Mention & { account: Account })[];
  },
  ctx: Context<unknown>,
  updated?: Date,
): Update {
  const object = toObject(post, ctx);
  return new Update({
    id: new URL(
      `#update-${(updated ?? object.updated)?.toString()}`,
      object.id!,
    ),
    actor: object.attributionId,
    tos: object.toIds,
    ccs: object.ccIds,
    object,
    published: object.updated,
  });
}

export function toDelete(
  post: Post & {
    account: Account & { owner: AccountOwner | null };
    replyTarget: Post | null;
    quoteTarget: Post | null;
    media: Medium[];
    poll: (Poll & { options: PollOption[] }) | null;
    mentions: (Mention & { account: Account })[];
  },
  ctx: Context<unknown>,
  deleted: Date = new Date(),
) {
  const object = toObject(post, ctx);
  return new Delete({
    id: new URL(`#delete-${deleted.toString()}`, object.id!),
    actor: object.attributionId,
    tos: object.toIds,
    ccs: object.ccIds,
    object: new Tombstone({ id: object.id }),
  });
}

export function toAnnounce(
  post: Post & {
    account: Account;
    sharing: (Post & { account: Account }) | null;
  },
  ctx: Context<unknown>,
): Announce {
  if (post.sharing == null) throw new Error("The post is not shared");
  if (post.visibility === "direct") throw new Error("Disallowed sharing");
  const handle = post.account.handle.replaceAll(/(?:^@)|(?:@[^@]+$)/g, "");
  return new vocab.Announce({
    id: new URL("#activity", post.iri),
    actor: new URL(post.account.iri),
    object: new URL(post.sharing.iri),
    published: toTemporalInstant(post.published),
    to:
      post.visibility === "public"
        ? vocab.PUBLIC_COLLECTION
        : ctx.getFollowersUri(handle),
    ccs:
      post.visibility === "private"
        ? []
        : [
            post.visibility === "public"
              ? ctx.getFollowersUri(handle)
              : vocab.PUBLIC_COLLECTION,
            new URL(post.sharing.account.iri),
          ],
  });
}

export function getRecipients(
  post: Post & { mentions: (Mention & { account: Account })[] },
): Recipient[] {
  return post.mentions.map((m) => ({
    id: new URL(m.account.iri),
    inboxId: new URL(m.account.inboxUrl),
    // For direct messages, don't use shared inbox to ensure privacy
    endpoints:
      post.visibility === "direct"
        ? null
        : m.account.sharedInboxUrl == null
          ? null
          : { sharedInbox: new URL(m.account.sharedInboxUrl) },
  }));
}

// cSpell: ignore ssrfcheck
