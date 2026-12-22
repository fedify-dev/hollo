import { type Context, getNodeInfo } from "@fedify/fedify";
import {
  type Actor,
  Announce,
  Block,
  Create,
  type DocumentLoader,
  Emoji,
  Follow,
  getActorHandle,
  getActorTypeName,
  isActor,
  Link,
  lookupObject,
  type Object as APObject,
  PropertyValue,
  Reject,
  Undo,
} from "@fedify/vocab";
import { lookupWebFinger } from "@fedify/webfinger";
import { getLogger } from "@logtape/logtape";
import { and, count, eq, inArray, isNotNull, sql } from "drizzle-orm";

import type { DatabaseLike } from "../db";
import { MEDIA_PROXY, type MediaProxyMode } from "../media-proxy";
import { isReply } from "../post-replies";
import { scheduleProxyCachePrefetchForMode } from "../proxy-cache";
import type { NewPinnedPost, Post } from "../schema";
import * as schema from "../schema";
import { type Uuid, uuidv7 } from "../uuid";
import { iterateCollection } from "./collection";
import { toDate } from "./date";
import {
  isPost,
  persistPost,
  persistSharingPost,
  updatePostStats,
} from "./post";

const logger = getLogger(["hollo", "federation", "account"]);

export const REMOTE_ACTOR_FETCH_POSTS = Number.parseInt(
  // oxlint-disable-next-line typescript/dot-notation
  process.env["REMOTE_ACTOR_FETCH_POSTS"] ?? "10",
  10,
);

export const REMOTE_ACTOR_STALENESS_DAYS = Number.parseInt(
  // oxlint-disable-next-line typescript/dot-notation
  process.env["REMOTE_ACTOR_STALENESS_DAYS"] ?? "7",
  10,
);

// oxlint-disable-next-line typescript/dot-notation
const refreshOnInteractionEnv = process.env["REFRESH_ACTORS_ON_INTERACTION"];
export const REFRESH_ACTORS_ON_INTERACTION =
  refreshOnInteractionEnv === "true" ||
  refreshOnInteractionEnv === "1" ||
  refreshOnInteractionEnv === "yes";

export type PersistAccountHandleConflictPolicy = "throw" | "skip";
export type AvatarCachePrefetchPolicy = "always" | "related" | "never";

export class AccountHandleConflictError extends Error {
  readonly actorIri: string;
  readonly handle: string;
  readonly conflictingAccount: schema.Account & {
    owner: schema.AccountOwner | null;
  };
  readonly reason: "local" | "unverified";

  constructor(
    actorIri: string,
    handle: string,
    conflictingAccount: schema.Account & {
      owner: schema.AccountOwner | null;
    },
    reason: "local" | "unverified",
  ) {
    super(
      reason === "local"
        ? `Refusing to reassign canonical handle ${handle} from local account ${conflictingAccount.iri} to remote actor ${actorIri}.`
        : `Could not verify that remote actor ${actorIri} canonically owns ${handle}; stale row ${conflictingAccount.iri} was kept.`,
    );
    this.name = "AccountHandleConflictError";
    this.actorIri = actorIri;
    this.handle = handle;
    this.conflictingAccount = conflictingAccount;
    this.reason = reason;
  }
}

export type PersistAccountOptions = {
  contextLoader?: DocumentLoader;
  documentLoader?: DocumentLoader;
  /** A bounded, HTTP-only lookup used by historical scraping. */
  objectLoader?: (iri: URL) => Promise<APObject | null>;
  accountAncestry?: ReadonlySet<string>;
  skipUpdate?: boolean;
  handleConflictPolicy?: PersistAccountHandleConflictPolicy;
  mediaProxyMode?: MediaProxyMode;
  avatarCachePrefetch?: AvatarCachePrefetchPolicy;
};

function getAcctUri(handle: string): string {
  return `acct:${handle.replace(/^@/, "")}`;
}

function isActivityStreamsSelfLink(link: {
  rel: string;
  type?: string;
  href?: string;
}): boolean {
  return (
    link.rel === "self" &&
    link.href != null &&
    (link.type === "application/activity+json" ||
      link.type?.match(
        /^application\/ld\+json\s*;\s*profile="https:\/\/www\.w3\.org\/ns\/activitystreams"$/,
      ) != null)
  );
}

async function verifyCanonicalHandleOwnership(
  handle: string,
  actorIri: string,
): Promise<boolean> {
  const acctUri = getAcctUri(handle);
  const descriptor = await lookupWebFinger(acctUri);
  if (descriptor == null || descriptor.subject !== acctUri) {
    return false;
  }
  return (
    descriptor.aliases?.includes(actorIri) === true ||
    descriptor.links?.some(
      (link) => isActivityStreamsSelfLink(link) && link.href === actorIri,
    ) === true
  );
}

async function deleteRemoteAccountForHandleReassignment(
  db: DatabaseLike,
  account: schema.Account,
): Promise<void> {
  const affectedFollowings = await db
    .select({ followingId: schema.follows.followingId })
    .from(schema.follows)
    .where(eq(schema.follows.followerId, account.id));
  const affectedFollowers = await db
    .select({ followerId: schema.follows.followerId })
    .from(schema.follows)
    .where(eq(schema.follows.followingId, account.id));
  await db
    .update(schema.accounts)
    .set({ successorId: null })
    .where(eq(schema.accounts.successorId, account.id));
  await db.delete(schema.accounts).where(eq(schema.accounts.id, account.id));
  for (const { followingId } of affectedFollowings) {
    await updateAccountStats(db, { id: followingId });
  }
  for (const { followerId } of affectedFollowers) {
    await updateAccountStats(db, { id: followerId });
  }
}

function skipAccountConflict(error: AccountHandleConflictError): void {
  logger.warning(
    "Skipping account refresh for actor {actorIri} with canonical handle {handle}; conflicting account {conflictingIri} remains because {reason}.",
    {
      actorIri: error.actorIri,
      handle: error.handle,
      conflictingIri: error.conflictingAccount.iri,
      reason: error.reason,
    },
  );
}

async function hasApprovedLocalFollowRelationship(
  db: DatabaseLike,
  accountId: Uuid,
): Promise<boolean> {
  const followedByLocal = await db
    .select({ iri: schema.follows.iri })
    .from(schema.follows)
    .innerJoin(
      schema.accountOwners,
      eq(schema.follows.followerId, schema.accountOwners.id),
    )
    .where(
      and(
        eq(schema.follows.followingId, accountId),
        isNotNull(schema.follows.approved),
      ),
    )
    .limit(1);
  if (followedByLocal.length > 0) return true;

  const followingLocal = await db
    .select({ iri: schema.follows.iri })
    .from(schema.follows)
    .innerJoin(
      schema.accountOwners,
      eq(schema.follows.followingId, schema.accountOwners.id),
    )
    .where(
      and(
        eq(schema.follows.followerId, accountId),
        isNotNull(schema.follows.approved),
      ),
    )
    .limit(1);
  return followingLocal.length > 0;
}

async function shouldPrefetchAvatar(
  db: DatabaseLike,
  account: schema.Account & { owner: schema.AccountOwner | null },
  mode: MediaProxyMode,
  avatarUrl: string | null | undefined,
  policy: AvatarCachePrefetchPolicy,
): Promise<boolean> {
  if (mode !== "cache" || avatarUrl == null) return false;
  if (account.owner != null || policy === "never") return false;
  if (policy === "always") return true;
  return await hasApprovedLocalFollowRelationship(db, account.id);
}

export function getFollowOrderingKey(
  followerIri: string,
  followingIri: string,
): string {
  return `follow:${followerIri}:${followingIri}`;
}

export function getBlockOrderingKey(
  blockerIri: string,
  blockeeIri: string,
): string {
  return `block:${blockerIri}:${blockeeIri}`;
}

export async function persistAccount(
  db: DatabaseLike,
  actor: Actor,
  baseUrl: string | URL,
  options: PersistAccountOptions = {},
): Promise<(schema.Account & { owner: schema.AccountOwner | null }) | null> {
  if (
    actor.id == null ||
    actor.inboxId == null ||
    (actor.name == null && actor.preferredUsername == null)
  ) {
    return null;
  }
  const actorId = actor.id;
  const existingAccount = await db.query.accounts.findFirst({
    with: { owner: true },
    where: { iri: { eq: actorId.href } },
  });
  if (options.skipUpdate && existingAccount != null) return existingAccount;
  if (existingAccount?.owner != null) return existingAccount;
  if (options.accountAncestry?.has(actorId.href))
    return existingAccount ?? null;
  options = {
    ...options,
    accountAncestry: new Set([
      ...(options.accountAncestry ?? []),
      actorId.href,
    ]),
  };
  const opts = { ...options, suppressError: true };
  let handle: string;
  try {
    handle = await getActorHandle(actor);
  } catch (e) {
    if (e instanceof TypeError) return null;
    throw e;
  }
  const conflictingAccount = await db.query.accounts.findFirst({
    with: { owner: true },
    where: {
      RAW: (accounts, { and, eq, ne }) =>
        and(eq(accounts.handle, handle), ne(accounts.iri, actorId.href))!,
    },
  });
  if (conflictingAccount?.owner != null) {
    const error = new AccountHandleConflictError(
      actorId.href,
      handle,
      conflictingAccount,
      "local",
    );
    if (options.handleConflictPolicy === "skip") {
      skipAccountConflict(error);
      return existingAccount ?? null;
    }
    throw error;
  }
  if (
    conflictingAccount != null &&
    !(await verifyCanonicalHandleOwnership(handle, actorId.href))
  ) {
    const error = new AccountHandleConflictError(
      actorId.href,
      handle,
      conflictingAccount,
      "unverified",
    );
    if (options.handleConflictPolicy === "skip") {
      skipAccountConflict(error);
      return existingAccount ?? null;
    }
    throw error;
  }
  const avatar = await actor.getIcon(opts);
  const cover = await actor.getImage(opts);
  const followers = await actor.getFollowers(opts);
  const successor = await actor.getSuccessor(opts);
  const successorId =
    successor == null
      ? null
      : ((
          await persistAccount(db, successor, baseUrl, {
            ...options,
            skipUpdate: true,
          })
        )?.id ?? null);
  const fieldHtmls: Record<string, string> = {};
  for await (const attachment of actor.getAttachments(opts)) {
    if (
      attachment instanceof PropertyValue &&
      attachment.name != null &&
      attachment.value != null
    ) {
      fieldHtmls[attachment.name.toString()] = attachment.value.toString();
    }
  }
  const emojis: Record<string, string> = {};
  for await (const tag of actor.getTags(opts)) {
    if (tag instanceof Emoji && tag.name != null) {
      const icon = await tag.getIcon(opts);
      if (icon?.url == null) continue;
      let href: string;
      if (icon.url instanceof Link) {
        if (icon.url.href == null) continue;
        href = icon.url.href.href;
      } else href = icon.url.href;
      emojis[tag.name.toString()] = href;
    }
  }
  const nodeInfo = await getNodeInfo(actorId, {
    parse: "best-effort",
  });
  const instanceValues: Omit<schema.NewInstance, "host"> = {
    software: nodeInfo?.software.name ?? null,
    softwareVersion:
      nodeInfo?.software == null || nodeInfo.software.version === "0.0.0"
        ? null
        : nodeInfo.software.version,
  };
  await db
    .insert(schema.instances)
    .values({
      host: actorId.host,
      ...instanceValues,
    })
    .onConflictDoUpdate({
      target: schema.instances.host,
      set: instanceValues,
    });
  const values: Omit<schema.NewAccount, "id" | "iri"> = {
    type: getActorTypeName(actor),
    name: actor?.name?.toString() ?? actor?.preferredUsername?.toString() ?? "",
    handle,
    bioHtml: actor.summary?.toString(),
    url: actor.url instanceof Link ? actor.url.href?.href : actor.url?.href,
    protected: actor.manuallyApprovesFollowers ?? false,
    avatarUrl:
      avatar?.url instanceof Link ? avatar.url.href?.href : avatar?.url?.href,
    coverUrl:
      cover?.url instanceof Link ? cover.url.href?.href : cover?.url?.href,
    inboxUrl: actor.inboxId.href,
    followersUrl: (followers?.id ?? actor?.followersId)?.href,
    sharedInboxUrl: actor.endpoints?.sharedInbox?.href,
    featuredUrl: actor.featuredId?.href,
    followingCount: (await actor.getFollowing(opts))?.totalItems ?? 0,
    followersCount: followers?.totalItems ?? 0,
    postsCount: (await actor.getOutbox(opts))?.totalItems ?? 0,
    successorId,
    aliases: actor?.aliasIds?.map((alias) => alias.href) ?? [],
    instanceHost: actorId.host,
    fieldHtmls,
    emojis,
    published: toDate(actor.published),
    fetched: new Date(),
  };
  await db.transaction(async (tx) => {
    if (conflictingAccount != null) {
      await deleteRemoteAccountForHandleReassignment(tx, conflictingAccount);
    }
    await tx
      .insert(schema.accounts)
      .values({
        id: uuidv7(),
        iri: actorId.href,
        ...values,
      })
      .onConflictDoUpdate({
        target: schema.accounts.iri,
        set: values,
        setWhere: eq(schema.accounts.iri, actorId.href),
      });
  });
  const account = await db.query.accounts.findFirst({
    with: { owner: true },
    where: { iri: { eq: actorId.href } },
  });
  if (account == null) return null;
  const mediaProxyMode = options.mediaProxyMode ?? MEDIA_PROXY;
  if (
    await shouldPrefetchAvatar(
      db,
      account,
      mediaProxyMode,
      values.avatarUrl,
      options.avatarCachePrefetch ?? "related",
    )
  ) {
    // This is cache warming only.  Account persistence should not wait for a
    // slow remote avatar CDN after the database row has already been stored.
    scheduleProxyCachePrefetchForMode(mediaProxyMode, values.avatarUrl);
  }
  const [{ posts }] = await db
    .select({ posts: count() })
    .from(schema.posts)
    .where(eq(schema.posts.accountId, account.id));
  if (posts > 0) return account;
  const featuredCollection = await actor.getFeatured(opts);
  if (featuredCollection != null) {
    const posts: Post[] = [];
    for await (const item of iterateCollection(featuredCollection, opts)) {
      if (!isPost(item)) continue;
      const post = await persistPost(db, item, baseUrl, {
        ...options,
        account,
        skipUpdate: true,
      });
      if (post == null) continue;
      posts.unshift(post);
    }
    for (const post of posts) {
      await db
        .insert(schema.pinnedPosts)
        .values({
          postId: post.id,
          accountId: post.accountId,
        } satisfies NewPinnedPost)
        .onConflictDoNothing();
    }
  }
  return account;
}

export async function persistAccountPosts(
  db: DatabaseLike,
  account: schema.Account & { owner: schema.AccountOwner | null },
  fetchPosts: number,
  baseUrl: URL | string,
  options: PersistAccountOptions & { suppressError?: boolean } = {},
): Promise<void> {
  if (fetchPosts < 1) return;
  const actor = await lookupObject(account.iri, options);
  if (!isActor(actor)) return;
  const outboxCollection = await actor.getOutbox(options);
  if (outboxCollection != null) {
    let i = 0;
    for await (const activity of iterateCollection(outboxCollection, options)) {
      if (activity instanceof Create) {
        const item = await activity.getObject(options);
        if (!isPost(item)) continue;
        const post = await persistPost(db, item, baseUrl, {
          ...options,
          account,
          skipUpdate: true,
        });
        if (post != null && isReply(post)) i++;
      } else if (activity instanceof Announce) {
        const item = await activity.getObject(options);
        if (!isPost(item)) continue;
        const post = await persistSharingPost(db, activity, item, baseUrl, {
          ...options,
          account,
        });
        if (post?.sharingId != null) {
          await updatePostStats(db, { id: post.sharingId });
        }
        if (post != null) i++;
      }
      if (i >= fetchPosts) break;
    }
  }
}

export async function persistAccountByIri(
  db: DatabaseLike,
  iri: string,
  baseUrl: URL | string,
  options: PersistAccountOptions = {},
): Promise<schema.Account | null> {
  const account = await db.query.accounts.findFirst({
    where: { iri: { eq: iri } },
  });
  if (account != null) return account;
  const actor =
    options.objectLoader == null
      ? await lookupObject(iri, options)
      : await options.objectLoader(new URL(iri));
  if (!isActor(actor) || actor.id == null) return null;
  return await persistAccount(db, actor, baseUrl, options);
}

export async function updateAccountStats(
  db: DatabaseLike,
  account: { id: Uuid } | { iri: string },
): Promise<void> {
  const id =
    "id" in account
      ? account.id
      : db
          .select({ id: schema.accounts.id })
          .from(schema.accounts)
          .where(eq(schema.accounts.iri, account.iri));
  const followingCount = db
    .select({ cnt: count() })
    .from(schema.follows)
    .where(
      and(
        eq(schema.follows.followerId, id),
        isNotNull(schema.follows.approved),
      ),
    );
  const followersCount = db
    .select({ cnt: count() })
    .from(schema.follows)
    .where(
      and(
        eq(schema.follows.followingId, id),
        isNotNull(schema.follows.approved),
      ),
    );
  const postsCount = db
    .select({ cnt: count() })
    .from(schema.posts)
    .where(eq(schema.posts.accountId, id));
  await db
    .update(schema.accounts)
    .set({
      followingCount: sql`${followingCount}`,
      followersCount: sql`${followersCount}`,
      postsCount: sql`${postsCount}`,
    })
    .where(
      and(
        "id" in account
          ? eq(schema.accounts.id, account.id)
          : eq(schema.accounts.iri, account.iri),
        inArray(
          schema.accounts.id,
          db.select({ id: schema.accountOwners.id }).from(schema.accountOwners),
        ),
      ),
    );
}

export async function followAccount(
  db: DatabaseLike,
  ctx: Context<unknown>,
  follower: schema.Account & { owner: schema.AccountOwner | null },
  following: schema.Account & { owner: schema.AccountOwner | null },
  options: {
    iri?: URL;
    shares?: boolean;
    notify?: boolean;
    languages?: string[];
  } = {},
): Promise<schema.Follow | null> {
  if (follower.owner == null) {
    throw new TypeError("Only local accounts can follow other accounts");
  }
  const result = await db
    .insert(schema.follows)
    .values({
      iri:
        options.iri?.href ??
        new URL(`#follows/${crypto.randomUUID()}`, follower.iri).href,
      followingId: following.id,
      followerId: follower.id,
      shares: options.shares ?? true,
      notify: options.notify ?? false,
      languages: options.languages ?? null,
      approved:
        following.owner == null || following.protected ? null : new Date(),
    } satisfies schema.NewFollow)
    .onConflictDoNothing()
    .returning();
  if (result.length < 1) {
    return (
      (await db.query.follows.findFirst({
        where: {
          followingId: { eq: following.id },
          followerId: { eq: follower.id },
        },
      })) ?? null
    );
  }
  await updateAccountStats(db, follower);
  await updateAccountStats(db, following);
  const follow = result[0];
  if (following.owner == null) {
    const orderingKey = getFollowOrderingKey(follower.iri, following.iri);
    await ctx.sendActivity(
      { username: follower.owner.handle },
      [
        {
          id: new URL(following.iri),
          inboxId: new URL(following.inboxUrl),
        },
      ],
      new Follow({
        id: new URL(follow.iri),
        actor: new URL(follower.iri),
        object: new URL(following.iri),
      }),
      {
        orderingKey,
        excludeBaseUris: [new URL(ctx.origin)],
      },
    );
  }
  return follow;
}

export async function unfollowAccount(
  db: DatabaseLike,
  ctx: Context<unknown>,
  follower: schema.Account & { owner: schema.AccountOwner | null },
  following: schema.Account & { owner: schema.AccountOwner | null },
): Promise<schema.Follow | null> {
  if (follower.owner == null) {
    throw new TypeError("Only local accounts can unfollow other accounts");
  }
  const result = await db
    .delete(schema.follows)
    .where(
      and(
        eq(schema.follows.followingId, following.id),
        eq(schema.follows.followerId, follower.id),
      ),
    )
    .returning();
  if (result.length < 1) return null;
  await updateAccountStats(db, follower);
  await updateAccountStats(db, following);
  if (following.owner == null) {
    const orderingKey = getFollowOrderingKey(follower.iri, following.iri);
    await ctx.sendActivity(
      { username: follower.owner.handle },
      [
        {
          id: new URL(following.iri),
          inboxId: new URL(following.inboxUrl),
        },
      ],
      new Undo({
        id: new URL(`#unfollows/${crypto.randomUUID()}`, follower.iri),
        actor: new URL(follower.iri),
        object: new Follow({
          id: new URL(result[0].iri),
          actor: new URL(follower.iri),
          object: new URL(following.iri),
        }),
      }),
      {
        orderingKey,
        excludeBaseUris: [new URL(ctx.origin)],
      },
    );
  }
  return result[0];
}

export async function removeFollower(
  db: DatabaseLike,
  ctx: Context<unknown>,
  following: schema.Account & { owner: schema.AccountOwner | null },
  follower: schema.Account & { owner: schema.AccountOwner | null },
): Promise<schema.Follow | null> {
  if (following.owner == null) {
    throw new TypeError("Only local accounts can remove followers");
  }
  const result = await db
    .delete(schema.follows)
    .where(
      and(
        eq(schema.follows.followingId, following.id),
        eq(schema.follows.followerId, follower.id),
      ),
    )
    .returning();
  if (result.length < 1) return null;
  const orderingKey = getFollowOrderingKey(follower.iri, following.iri);
  await ctx.sendActivity(
    { username: following.owner.handle },
    {
      id: new URL(follower.iri),
      inboxId: new URL(follower.inboxUrl),
      endpoints:
        follower.sharedInboxUrl == null
          ? null
          : {
              sharedInbox: new URL(follower.sharedInboxUrl),
            },
    },
    new Reject({
      id: new URL(`#reject/${crypto.randomUUID()}`, following.iri),
      actor: new URL(following.iri),
      object: new Follow({
        id: new URL(result[0].iri),
        actor: new URL(follower.iri),
        object: new URL(following.iri),
      }),
    }),
    {
      orderingKey,
      excludeBaseUris: [new URL(ctx.origin)],
    },
  );
  return result[0];
}

export async function blockAccount(
  db: DatabaseLike,
  ctx: Context<unknown>,
  blocker: schema.AccountOwner & { account: schema.Account },
  blockee: schema.Account & { owner: schema.AccountOwner | null },
): Promise<schema.Block | null> {
  const result = await db
    .insert(schema.blocks)
    .values({
      accountId: blocker.id,
      blockedAccountId: blockee.id,
    })
    .onConflictDoNothing()
    .returning();
  if (result.length < 1) return null;
  if (blockee.owner == null) {
    await unfollowAccount(
      db,
      ctx,
      { ...blocker.account, owner: blocker },
      blockee,
    );
    await removeFollower(
      db,
      ctx,
      { ...blocker.account, owner: blocker },
      blockee,
    );
    const orderingKey = getBlockOrderingKey(blocker.account.iri, blockee.iri);
    await ctx.sendActivity(
      { username: blocker.handle },
      { id: new URL(blockee.iri), inboxId: new URL(blockee.inboxUrl) },
      new Block({
        id: new URL(`#block/${blockee.id}`, blocker.account.iri),
        actor: new URL(blocker.account.iri),
        object: new URL(blockee.iri),
      }),
      {
        orderingKey,
        excludeBaseUris: [new URL(ctx.origin)],
      },
    );
  }
  return result[0];
}

// TODO: define unblockAccount()

/**
 * Checks if a remote actor's data is stale based on the fetched timestamp.
 * @param account The account to check
 * @returns `true` if the account is stale and should be refreshed
 */
export function isActorStale(account: schema.Account): boolean {
  // Local accounts are never considered stale
  if (account.fetched == null) return false;

  const stalenessMs = REMOTE_ACTOR_STALENESS_DAYS * 24 * 60 * 60 * 1000;
  const staleThreshold = new Date(Date.now() - stalenessMs);
  return account.fetched < staleThreshold;
}

/**
 * Refreshes a remote actor's data asynchronously (fire-and-forget).
 * This function does not await the refresh operation and will not throw errors.
 * @param db The database connection
 * @param account The account to refresh
 * @param baseUrl The base URL for the federation context
 * @param options Document loader options
 */
export function refreshActorAsync(
  db: DatabaseLike,
  account: schema.Account,
  baseUrl: URL | string,
  options: Omit<PersistAccountOptions, "handleConflictPolicy"> = {},
): void {
  // Fire-and-forget: don't await the promise
  lookupObject(account.iri, options)
    .then(async (actor) => {
      if (!isActor(actor) || actor.id == null) return;
      await persistAccount(db, actor, baseUrl, {
        ...options,
        handleConflictPolicy: "skip",
      });
    })
    .catch(() => {
      // Silently ignore errors - refreshing actor metadata is not critical
    });
}

/**
 * Checks if a remote actor is stale and triggers an async refresh if needed.
 * This is meant to be called when processing activities (Announce, Create, etc.)
 * @param db The database connection
 * @param account The account to check and potentially refresh
 * @param baseUrl The base URL for the federation context
 * @param options Document loader options
 */
export function refreshActorIfStale(
  db: DatabaseLike,
  account: schema.Account,
  baseUrl: URL | string,
  options: {
    contextLoader?: DocumentLoader;
    documentLoader?: DocumentLoader;
  } = {},
): void {
  if (isActorStale(account)) {
    refreshActorAsync(db, account, baseUrl, options);
  }
}
