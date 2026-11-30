import { createHmac, timingSafeEqual } from "node:crypto";

import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  getBlockedAccountIdsSubquery,
  getMutedAccountIdsSubquery,
} from "./api/visibility";
import { db, type DatabaseLike } from "./db";
import { SECRET_KEY } from "./env";
import { TIMELINE_INBOXES } from "./federation/timeline";
import { extractText } from "./html";
import type { McpPostPermissions } from "./mcp-permissions";
import {
  accountOwners,
  accounts,
  blocks,
  bookmarks,
  follows,
  listMembers,
  listPosts,
  lists,
  mentions,
  pinnedPosts,
  posts,
  timelinePosts,
} from "./schema";
import { isUuid, type Uuid } from "./uuid";

const postColumns = {
  id: posts.id,
  iri: posts.iri,
  url: posts.url,
  title: posts.name,
  summary: posts.summary,
  html: posts.contentHtml,
  published: posts.published,
  visibility: posts.visibility,
  replyTargetId: posts.replyTargetId,
  author: { id: accounts.id, handle: accounts.handle },
};
const accountColumns = {
  id: accounts.id,
  name: accounts.name,
  handle: accounts.handle,
  url: accounts.url,
  iri: accounts.iri,
  bioHtml: accounts.bioHtml,
};
const postQuery = (database: DatabaseLike = db) =>
  database
    .select(postColumns)
    .from(posts)
    .innerJoin(accounts, eq(accounts.id, posts.accountId));
type ReadPost = Awaited<ReturnType<typeof postQuery>>[number];
const postSearchBatchSize = 32;
const postSearchScanLimit = 128;

async function renderPost({ html, replyTargetId: _reply, ...post }: ReadPost) {
  return { ...post, url: post.url ?? post.iri, text: await extractText(html) };
}

async function renderAccount({
  bioHtml,
  ...account
}: Pick<typeof accounts.$inferSelect, keyof typeof accountColumns>) {
  return {
    ...account,
    url: account.url ?? account.iri,
    bio: await extractText(bioHtml),
  };
}

function visibleAccount(
  owner: Uuid,
  id: typeof accounts.id | typeof posts.accountId = accounts.id,
) {
  return and(
    notInArray(id, getBlockedAccountIdsSubquery(owner)),
    notInArray(id, getMutedAccountIdsSubquery(owner)),
    notInArray(
      id,
      db
        .select({ id: blocks.accountId })
        .from(blocks)
        .where(eq(blocks.blockedAccountId, owner)),
    ),
  );
}

type PageInput = { limit?: number; cursor?: string };
type SuppressionFilter = (iri: typeof posts.iri) => SQL;
type ScopeKey = readonly string[];
export class McpReadError extends Error {}

function signature(owner: Uuid, key: ScopeKey, id: Uuid) {
  return createHmac("sha256", SECRET_KEY)
    .update(JSON.stringify(["mcp-page-v1", owner, key, id]))
    .digest();
}

function cursorId(
  owner: Uuid,
  key: ScopeKey,
  cursor?: string,
): Uuid | undefined {
  if (cursor == null) return undefined;
  const match = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(cursor);
  const id = match?.[1];
  if (id != null && isUuid(id) && match != null) {
    const expected = signature(owner, key, id);
    const received = Buffer.from(match[2], "base64url");
    if (
      received.length === expected.length &&
      timingSafeEqual(received, expected)
    ) {
      return id;
    }
  }
  throw new McpReadError("Invalid page cursor.");
}

function pageLimit(input: PageInput) {
  return Math.min(50, Math.max(1, input.limit ?? 20));
}

function encodeCursor(owner: Uuid, key: ScopeKey, id: Uuid) {
  return `${id}.${signature(owner, key, id).toString("base64url")}`;
}

function page<T extends { id: Uuid }>(
  rows: T[],
  owner: Uuid,
  key: ScopeKey,
  limit: number,
) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    next_cursor:
      last != null && rows.length > limit
        ? encodeCursor(owner, key, last.id)
        : null,
  };
}

export function createMcpLocalReads(
  isNotSuppressed: SuppressionFilter,
  useTimelineInboxes = TIMELINE_INBOXES,
  permissions: McpPostPermissions = {},
) {
  const visiblePost = (owner: Uuid, includeDirect = false) => {
    const recipient = or(
      eq(posts.accountId, owner),
      exists(
        db
          .select({ id: mentions.postId })
          .from(mentions)
          .where(
            and(eq(mentions.postId, posts.id), eq(mentions.accountId, owner)),
          ),
      ),
    );
    return and(
      or(
        inArray(posts.visibility, ["public", "unlisted"]),
        permissions.followers
          ? and(
              eq(posts.visibility, "private"),
              or(
                recipient,
                exists(
                  db
                    .select({ id: follows.followingId })
                    .from(follows)
                    .where(
                      and(
                        eq(follows.followerId, owner),
                        eq(follows.followingId, posts.accountId),
                        isNotNull(follows.approved),
                      ),
                    ),
                ),
              ),
            )
          : undefined,
        includeDirect && permissions.direct
          ? and(eq(posts.visibility, "direct"), recipient)
          : undefined,
      ),
      isNull(posts.sharingId),
      lte(posts.published, sql`CURRENT_TIMESTAMP + INTERVAL '5 minutes'`),
      visibleAccount(owner, posts.accountId),
      isNotSuppressed(posts.iri),
    );
  };

  async function postPage(
    owner: Uuid,
    key: ScopeKey,
    input: PageInput,
    filter: SQL | undefined,
  ) {
    const limit = pageLimit(input);
    const before = cursorId(owner, key, input.cursor);
    const result = page(
      await postQuery()
        .where(
          and(
            visiblePost(owner),
            filter,
            before == null ? undefined : lt(posts.id, before),
          ),
        )
        .orderBy(desc(posts.id))
        .limit(limit + 1),
      owner,
      key,
      limit,
    );
    return {
      posts: await Promise.all(result.items.map(renderPost)),
      next_cursor: result.next_cursor,
    };
  }

  async function searchPosts(owner: Uuid, input: PageInput, query: string) {
    const key = ["search", "posts", query];
    let before = cursorId(owner, key, input.cursor);
    const limit = pageLimit(input);
    const needle = query.toLowerCase();
    const matches: Awaited<ReturnType<typeof renderPost>>[] = [];

    // Decode the same HTML that gets returned rather than searching markup.
    // Each batch is private to the scan; the page limit counts matches only.
    for (
      let scanned = 0;
      scanned < postSearchScanLimit;
      scanned += postSearchBatchSize
    ) {
      const rows = await postQuery()
        .where(
          and(
            visiblePost(owner),
            before == null ? undefined : lt(posts.id, before),
          ),
        )
        .orderBy(desc(posts.id))
        .limit(postSearchBatchSize + 1);
      for (const row of rows.slice(0, postSearchBatchSize)) {
        before = row.id;
        const result = await renderPost(row);
        if (
          !result.text?.toLowerCase().includes(needle) &&
          !result.title?.toLowerCase().includes(needle)
        )
          continue;
        if (matches.length === limit) {
          return {
            posts: matches,
            next_cursor: encodeCursor(owner, key, matches.at(-1)!.id),
          };
        }
        matches.push(result);
      }
      if (rows.length <= postSearchBatchSize)
        return { posts: matches, next_cursor: null };
    }
    // The scan budget can end before the page fills. Resume after the last
    // examined row, including when no match has been seen yet.
    return {
      posts: matches,
      next_cursor: before == null ? null : encodeCursor(owner, key, before),
    };
  }

  async function findAccount(owner: Uuid, identifier: string) {
    return (
      (await findAccountExact(owner, identifier)) ??
      (await lookupNormalizedAuthority(
        identifier,
        async () =>
          (await db.query.accounts.findFirst({
            columns: { id: true },
            where: { iri: { eq: identifier } },
          })) != null,
        (url) => findAccountExact(owner, url),
      ))
    );
  }

  async function findAccountExact(owner: Uuid, identifier: string) {
    const handle = identifier.startsWith("@") ? identifier : `@${identifier}`;
    const canonical = alias(accounts, "mcp_canonical_account");
    const byUrl = URL.canParse(identifier);
    const [account, other] = await db
      .select(accountColumns)
      .from(accounts)
      .where(
        and(
          visibleAccount(owner),
          byUrl
            ? or(
                eq(accounts.iri, identifier),
                and(
                  eq(accounts.url, identifier),
                  notExists(
                    db
                      .select({ id: canonical.id })
                      .from(canonical)
                      .where(eq(canonical.iri, identifier)),
                  ),
                ),
              )
            : eq(accounts.handle, handle),
        ),
      )
      .orderBy(desc(sql`${accounts.iri} = ${identifier}`), asc(accounts.id))
      .limit(2);
    if (other != null && account.iri !== identifier) {
      throw new McpReadError("Use the account's canonical URL or handle.");
    }
    return account ?? null;
  }

  async function findPost(
    owner: Uuid,
    url: string,
    database: DatabaseLike = db,
  ) {
    return (
      (await findPostExact(owner, url, database)) ??
      (await lookupNormalizedAuthority(
        url,
        async () =>
          (await database.query.posts.findFirst({
            columns: { id: true },
            where: { iri: { eq: url } },
          })) != null,
        (normalized) => findPostExact(owner, normalized, database),
      ))
    );
  }

  // Keep paths and query strings verbatim. Do not turn an invalid spelling
  // or a URL with credentials into a different local identifier.
  async function lookupNormalizedAuthority<T>(
    input: string,
    hasExactCanonical: () => Promise<boolean>,
    lookup: (normalized: string) => Promise<T | null>,
  ) {
    const authority = /^https?:\/\/[^/?#\\\s]+(?=[/?#]|$)/i.exec(input)?.[0];
    if (authority == null || !URL.canParse(authority)) return null;
    const url = new URL(authority);
    if (url.username !== "" || url.password !== "" || url.origin === authority)
      return null;
    return (await hasExactCanonical())
      ? null
      : await lookup(url.origin + input.slice(authority.length));
  }

  async function findPostExact(
    owner: Uuid,
    url: string,
    database: DatabaseLike,
  ) {
    const canonical = alias(posts, "mcp_canonical_post");
    const [post, other] = await postQuery(database)
      .where(
        and(
          visiblePost(owner, true),
          or(
            eq(posts.iri, url),
            and(
              eq(posts.url, url),
              notExists(
                database
                  .select({ id: canonical.id })
                  .from(canonical)
                  .where(eq(canonical.iri, url)),
              ),
            ),
          ),
        ),
      )
      .orderBy(desc(sql`${posts.iri} = ${url}`), asc(posts.id))
      .limit(2);
    if (other != null && post.iri !== url) {
      throw new McpReadError("Use the post's canonical URL.");
    }
    return post ?? null;
  }

  return {
    async search(
      owner: Uuid,
      input: PageInput & { query: string; type?: "posts" | "accounts" },
    ) {
      if (input.type == null && input.cursor != null) {
        throw new McpReadError(
          "Choose a result type before using a search cursor.",
        );
      }
      const query = input.query.trim();
      if (query.length === 0) throw new McpReadError("Enter a search query.");
      const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
      const limit = pageLimit(input);
      const accountSearch = async () => {
        const key = ["search", "accounts", query];
        const before = cursorId(owner, key, input.cursor);
        const result = page(
          await db
            .select(accountColumns)
            .from(accounts)
            .where(
              and(
                visibleAccount(owner),
                or(
                  sql`${accounts.name} ILIKE ${pattern}`,
                  sql`${accounts.handle} ILIKE ${pattern}`,
                ),
                before == null ? undefined : lt(accounts.id, before),
              ),
            )
            .orderBy(desc(accounts.id))
            .limit(limit + 1),
          owner,
          key,
          limit,
        );
        return {
          accounts: await Promise.all(result.items.map(renderAccount)),
          next_cursor: result.next_cursor,
        };
      };
      const [postResults, accountResults] = await Promise.all([
        input.type === "accounts" ? null : searchPosts(owner, input, query),
        input.type === "posts" ? null : accountSearch(),
      ]);
      return {
        ...(postResults == null
          ? {}
          : {
              posts: postResults.posts,
              next_posts_cursor: postResults.next_cursor,
            }),
        ...(accountResults == null
          ? {}
          : {
              accounts: accountResults.accounts,
              next_accounts_cursor: accountResults.next_cursor,
            }),
      };
    },

    async getAccount(owner: Uuid, identifier: string) {
      const account = await findAccount(owner, identifier);
      return account == null ? null : await renderAccount(account);
    },

    async getPost(owner: Uuid, url: string) {
      const post = await findPost(owner, url);
      return post == null ? null : await renderPost(post);
    },

    async getThread(owner: Uuid, url: string) {
      const thread = await db.transaction(
        async (database) => {
          const root = await findPost(owner, url, database);
          if (root == null) return null;
          const visibleRelative = visiblePost(
            owner,
            root.visibility === "direct" && permissions.directThread === true,
          );
          const ancestors: ReadPost[] = [];
          const replies: ReadPost[] = [];
          const seen = new Set([root.id]);
          let ancestor = root.replyTargetId;
          while (
            ancestor != null &&
            ancestors.length < 32 &&
            !seen.has(ancestor)
          ) {
            const [parent] = await postQuery(database)
              .where(and(visibleRelative, eq(posts.id, ancestor)))
              .limit(1);
            if (parent == null) break;
            ancestors.unshift(parent);
            seen.add(parent.id);
            ancestor = parent.replyTargetId;
          }
          let frontier = [root.id];
          let limited = false;
          while (frontier.length > 0) {
            const remaining = 100 - replies.length;
            const children = await postQuery(database)
              .where(
                and(
                  visibleRelative,
                  inArray(posts.replyTargetId, frontier),
                  notInArray(posts.id, [...seen]),
                ),
              )
              .orderBy(asc(posts.id))
              .limit(remaining + 1);
            if (children.length > remaining) limited = true;
            const batch = children.slice(0, remaining);
            for (const child of batch) seen.add(child.id);
            replies.push(...batch);
            frontier = batch.map((child) => child.id);
          }
          const furtherVisibleAncestor =
            ancestors.length === 32 && ancestor != null && !seen.has(ancestor)
              ? (
                  await postQuery(database)
                    .where(and(visibleRelative, eq(posts.id, ancestor)))
                    .limit(1)
                ).length !== 0
              : false;
          return {
            root,
            ancestors,
            replies,
            seen,
            truncated: limited || furtherVisibleAncestor,
          };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
      if (thread == null) return null;
      const { root, ancestors, replies, seen, truncated } = thread;
      const item = async (post: ReadPost) => ({
        ...(await renderPost(post)),
        reply_to:
          post.replyTargetId != null && seen.has(post.replyTargetId)
            ? post.replyTargetId
            : null,
      });
      return {
        post: await item(root),
        ancestors: await Promise.all(ancestors.map(item)),
        replies: await Promise.all(replies.map(item)),
        truncated,
      };
    },

    async listAccountPosts(
      owner: Uuid,
      input: PageInput & { account: string; include_pinned?: boolean },
    ) {
      const account = await findAccount(owner, input.account);
      if (account == null) return null;
      const recent = await postPage(
        owner,
        ["account_posts", account.id],
        input,
        eq(posts.accountId, account.id),
      );
      if (!input.include_pinned) return recent;
      const pinned = await postQuery()
        .innerJoin(pinnedPosts, eq(pinnedPosts.postId, posts.id))
        .where(and(visiblePost(owner), eq(pinnedPosts.accountId, account.id)))
        .orderBy(desc(pinnedPosts.index))
        .limit(51);
      return {
        ...recent,
        pinned: await Promise.all(pinned.slice(0, 50).map(renderPost)),
        pinned_truncated: pinned.length > 50,
      };
    },

    listBookmarks(owner: Uuid, input: PageInput) {
      return postPage(
        owner,
        ["bookmarks"],
        input,
        exists(
          db
            .select({ id: bookmarks.postId })
            .from(bookmarks)
            .where(
              and(
                eq(bookmarks.postId, posts.id),
                eq(bookmarks.accountOwnerId, owner),
              ),
            ),
        ),
      );
    },

    async getTimeline(
      owner: Uuid,
      input: PageInput &
        (
          | { type: "home" }
          | { type: "list"; list_id?: Uuid; list_name?: string }
        ),
    ) {
      const followed = db
        .select({ id: follows.followingId })
        .from(follows)
        .where(and(eq(follows.followerId, owner), isNotNull(follows.approved)));
      const parent = alias(posts, "mcp_timeline_parent");
      if (input.type === "home") {
        if (useTimelineInboxes) {
          return await postPage(
            owner,
            ["home"],
            input,
            exists(
              db
                .select({ id: timelinePosts.postId })
                .from(timelinePosts)
                .where(
                  and(
                    eq(timelinePosts.accountId, owner),
                    eq(timelinePosts.postId, posts.id),
                  ),
                ),
            ),
          );
        }
        const [account] = await db
          .select({ tags: accountOwners.followedTags })
          .from(accountOwners)
          .where(eq(accountOwners.id, owner))
          .limit(1);
        const exclusive = db
          .select({ id: listMembers.accountId })
          .from(listMembers)
          .innerJoin(lists, eq(listMembers.listId, lists.id))
          .where(
            and(eq(lists.accountOwnerId, owner), eq(lists.exclusive, true)),
          );
        const tags = account?.tags.map((tag) => sql`${`#${tag}`}`) ?? [];
        return await postPage(
          owner,
          ["home"],
          input,
          and(
            or(
              eq(posts.accountId, owner),
              and(
                inArray(posts.accountId, followed),
                notInArray(posts.accountId, exclusive),
              ),
              exists(
                db
                  .select({ id: mentions.postId })
                  .from(mentions)
                  .where(
                    and(
                      eq(mentions.accountId, owner),
                      eq(mentions.postId, posts.id),
                    ),
                  ),
              ),
              tags.length === 0
                ? undefined
                : sql`${posts.tags} ?| ARRAY[${sql.join(tags, sql`, `)}]`,
            ),
            or(
              isNull(posts.replyTargetId),
              exists(
                db
                  .select({ id: parent.id })
                  .from(parent)
                  .where(
                    and(
                      eq(parent.id, posts.replyTargetId),
                      or(
                        eq(parent.accountId, owner),
                        inArray(parent.accountId, followed),
                      ),
                    ),
                  ),
              ),
            ),
          ),
        );
      }
      const selection = input.list_id == null ? input.list_name : input.list_id;
      if (selection == null) throw new McpReadError("Choose a list.");
      const matching = await db
        .select({
          id: lists.id,
          name: lists.title,
          replies: lists.repliesPolicy,
        })
        .from(lists)
        .where(
          and(
            eq(lists.accountOwnerId, owner),
            input.list_id == null
              ? eq(lists.title, selection)
              : eq(lists.id, input.list_id),
          ),
        )
        .orderBy(asc(lists.id))
        .limit(51);
      if (matching.length === 0) return null;
      if (matching.length > 1) {
        return {
          candidates: matching
            .slice(0, 50)
            .map(({ id, name }) => ({ id, name })),
          candidates_truncated: matching.length > 50,
        };
      }
      const [list] = matching;
      if (useTimelineInboxes) {
        return await postPage(
          owner,
          ["list", list.id],
          input,
          exists(
            db
              .select({ id: listPosts.postId })
              .from(listPosts)
              .where(
                and(
                  eq(listPosts.listId, list.id),
                  eq(listPosts.postId, posts.id),
                ),
              ),
          ),
        );
      }
      const members = db
        .select({ id: listMembers.accountId })
        .from(listMembers)
        .where(eq(listMembers.listId, list.id));
      return await postPage(
        owner,
        ["list", list.id],
        input,
        and(
          inArray(posts.accountId, members),
          or(
            isNull(posts.replyTargetId),
            list.replies === "none"
              ? undefined
              : exists(
                  db
                    .select({ id: parent.id })
                    .from(parent)
                    .where(
                      and(
                        eq(parent.id, posts.replyTargetId),
                        or(
                          eq(parent.accountId, owner),
                          inArray(
                            parent.accountId,
                            list.replies === "followed" ? followed : members,
                          ),
                        ),
                      ),
                    ),
                ),
          ),
        ),
      );
    },
  };
}
