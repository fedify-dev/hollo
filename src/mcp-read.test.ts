import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { cleanDatabase } from "../tests/helpers";
import { createAccount } from "../tests/helpers/oauth";
import { db } from "./db";
import { createMcpLocalReads, McpReadError } from "./mcp-read";
import {
  accounts,
  blocks,
  bookmarks,
  follows,
  listMembers,
  listPosts,
  lists,
  mentions,
  mutes,
  type NewPost,
  pinnedPosts,
  posts,
  timelinePosts,
} from "./schema";
import { type Uuid, uuidv7 } from "./uuid";

const reads = createMcpLocalReads(
  (iri) => sql`${iri} <> 'https://hollo.test/posts/suppressed'`,
);
const postUrl = (name: string) => `https://hollo.test/posts/${name}`;

async function createPost(
  accountId: Uuid,
  name: string,
  other: Partial<NewPost> = {},
) {
  const id = uuidv7();
  const parent =
    other.replyTargetId == null
      ? null
      : await db.query.posts.findFirst({
          columns: { iri: true },
          where: { id: { eq: other.replyTargetId } },
        });
  await db.insert(posts).values({
    id,
    accountId,
    type: "Note",
    visibility: "public",
    iri: postUrl(name),
    url: postUrl(name),
    published: new Date(),
    contentHtml: `<p>MCP fixtures: ${name}</p>`,
    inReplyToIri: parent?.iri,
    ...other,
  });
  return id;
}

describe("Local MCP read services", () => {
  beforeEach(cleanDatabase);

  it("searches decoded text before applying the match limit", async () => {
    const { id: owner } = await createAccount();
    const blocking = await createAccount({ username: "blocking" });
    const oldest = await createPost(owner, "old", {
      contentHtml: "<p>Research &amp; <em>design</em></p>",
    });
    const newest = await createPost(owner, "new", {
      contentHtml: "<p>research &#38; design</p>",
    });
    await createPost(owner, "markup", {
      contentHtml: '<p title="research & design">Unrelated</p>',
    });
    await createPost(blocking.id, "blocked", {
      contentHtml: "<p>Research &amp; design</p>",
    });
    await db
      .insert(blocks)
      .values({ accountId: blocking.id, blockedAccountId: owner });
    const input = {
      type: "posts",
      query: "Research & design",
      limit: 1,
    } as const;
    const first = await reads.search(owner, input);
    expect(first).toMatchObject({
      posts: [{ id: newest, text: "research & design" }],
    });
    expect(first.next_posts_cursor).toBeTruthy();
    expect(
      await reads.search(owner, { ...input, cursor: first.next_posts_cursor! }),
    ).toMatchObject({
      posts: [{ id: oldest, text: "Research & design" }],
      next_posts_cursor: null,
    });
  });

  it("resumes a bounded text scan even when the first page has no match", async () => {
    const { id: owner } = await createAccount();
    const match = await createPost(owner, "match", {
      contentHtml: "<p>Old match</p>",
    });
    const newer = new Date(Date.now() + 1_000);
    await db.insert(posts).values(
      Array.from({ length: 129 }, (_, index) => ({
        id: uuidv7(+newer + index),
        iri: postUrl(`unrelated-${index}`),
        accountId: owner,
        type: "Note" as const,
        visibility: "public" as const,
        published: newer,
        contentHtml: "<p>Unrelated text</p>",
      })),
    );
    const input = { type: "posts", query: "Old match", limit: 1 } as const;
    const first = await reads.search(owner, input);
    expect(first).toMatchObject({ posts: [] });
    expect(first.next_posts_cursor).toBeTruthy();
    expect(
      await reads.search(owner, { ...input, cursor: first.next_posts_cursor! }),
    ).toMatchObject({ posts: [{ id: match }], next_posts_cursor: null });
  });

  it("includes unlisted posts and applies block and suppression filters before pagination", async () => {
    const owner = await createAccount();
    const author = await createAccount({ username: "writer" });
    const blocked = await createAccount({ username: "blocked" });
    await db
      .insert(blocks)
      .values({ accountId: blocked.id, blockedAccountId: owner.id });
    const first = await createPost(author.id, "first");
    const last = await createPost(author.id, "last");
    const unlisted = await createPost(author.id, "unlisted", {
      visibility: "unlisted",
    });
    await createPost(author.id, "private", { visibility: "private" });
    await createPost(author.id, "suppressed");
    await createPost(blocked.id, "blocked");
    const input = { type: "posts", query: "MCP fixtures", limit: 1 } as const;
    const result = await reads.search(owner.id, input);
    expect(result.posts).toMatchObject([
      { id: unlisted, visibility: "unlisted" },
    ]);
    expect(result.next_posts_cursor).toBeTruthy();
    const cursor = result.next_posts_cursor!;
    const second = await reads.search(owner.id, { ...input, cursor });
    expect(second.posts?.map((post) => post.id)).toEqual([last]);
    const third = await reads.search(owner.id, {
      ...input,
      cursor: second.next_posts_cursor!,
    });
    expect(third.posts?.map((post) => post.id)).toEqual([first]);
    expect(third.next_posts_cursor).toBeNull();
    await expect(
      reads.search(author.id, { ...input, cursor }),
    ).rejects.toBeInstanceOf(McpReadError);
    await expect(
      reads.search(owner.id, { ...input, query: "other", cursor }),
    ).rejects.toBeInstanceOf(McpReadError);
    expect(await reads.getPost(owner.id, postUrl("private"))).toBeNull();
    expect(await reads.getAccount(owner.id, "blocked@hollo.test")).toBeNull();
    expect(await reads.getAccount(owner.id, "writer@hollo.test")).toMatchObject(
      { id: author.id },
    );
  });

  it("keeps thread relationships and pinned posts inside the visible result", async () => {
    const owner = await createAccount();
    const parent = await createPost(owner.id, "hidden-parent", {
      visibility: "unlisted",
    });
    const root = await createPost(owner.id, "root", { replyTargetId: parent });
    const child = await createPost(owner.id, "child", { replyTargetId: root });
    const hidden = await createPost(owner.id, "hidden-reply", {
      visibility: "direct",
      replyTargetId: root,
    });
    const descendant = await createPost(owner.id, "behind-hidden-reply", {
      replyTargetId: hidden,
    });
    await db.insert(pinnedPosts).values([
      { accountId: owner.id, postId: parent },
      { accountId: owner.id, postId: root },
    ]);
    const thread = await reads.getThread(owner.id, postUrl("root"));
    expect(thread).toMatchObject({
      post: { id: root, reply_to: parent },
      ancestors: [{ id: parent, visibility: "unlisted" }],
      replies: [{ id: child, reply_to: root }],
      truncated: false,
    });
    const result = await reads.listAccountPosts(owner.id, {
      account: "@hollo@hollo.test",
      include_pinned: true,
      limit: 1,
    });
    expect(result).toMatchObject({
      posts: [{ id: descendant }],
    });
    const pinned = result != null && "pinned" in result ? result.pinned : [];
    expect(pinned.map(({ id }) => id)).toEqual(
      expect.arrayContaining([root, parent]),
    );
    expect(pinned).toHaveLength(2);
    expect(result?.next_cursor).toBeTruthy();
  });

  it("uses canonical identifiers rather than guessing among display URLs", async () => {
    const owner = await createAccount();
    const first = await createAccount({ username: "first" });
    const second = await createAccount({ username: "second" });
    const display = "https://hollo.test/profile";
    for (const account of [first, second]) {
      await db
        .update(accounts)
        .set({ url: display })
        .where(eq(accounts.id, account.id));
    }
    await expect(reads.getAccount(owner.id, display)).rejects.toBeInstanceOf(
      McpReadError,
    );
    expect(
      await reads.getAccount(owner.id, "https://hollo.test/@first"),
    ).toMatchObject({ id: first.id });
    expect(
      await reads.getAccount(owner.id, "https://HOLLO.test:443/@first"),
    ).toMatchObject({ id: first.id });
    expect(await reads.getAccount(owner.id, "second@hollo.test")).toMatchObject(
      { id: second.id },
    );

    const displayPost = postUrl("display");
    const canonical = await createPost(first.id, "first", { url: displayPost });
    await createPost(second.id, "second", { url: displayPost });
    await expect(reads.getPost(owner.id, displayPost)).rejects.toBeInstanceOf(
      McpReadError,
    );
    expect(await reads.getPost(owner.id, postUrl("first"))).toMatchObject({
      id: canonical,
    });
    expect(
      await reads.getPost(owner.id, "https://HOLLO.test:443/posts/first"),
    ).toMatchObject({ id: canonical });
    const direct = await createPost(owner.id, "display");
    expect(await reads.getPost(owner.id, displayPost)).toMatchObject({
      id: direct,
    });
    await db
      .update(posts)
      .set({ visibility: "private" })
      .where(eq(posts.id, direct));
    expect(await reads.getPost(owner.id, displayPost)).toBeNull();
    expect(
      await reads.getPost(owner.id, "https://HOLLO.test:443/posts/display"),
    ).toBeNull();
    const firstIri = "https://hollo.test/@first";
    await db
      .update(accounts)
      .set({ url: firstIri })
      .where(eq(accounts.id, second.id));
    await db
      .insert(blocks)
      .values({ accountId: owner.id, blockedAccountId: first.id });
    expect(await reads.getAccount(owner.id, firstIri)).toBeNull();
    expect(
      await reads.getAccount(owner.id, "https://HOLLO.test:443/@first"),
    ).toBeNull();
  });

  it("requires separate scopes and checks the follower or recipient for protected posts", async () => {
    const owner = await createAccount();
    const author = await createAccount({ username: "sender" });
    const stranger = await createAccount({ username: "other" });
    const followers = createMcpLocalReads(() => sql`TRUE`, false, {
      followers: true,
    });
    const direct = createMcpLocalReads(() => sql`TRUE`, false, {
      direct: true,
    });
    const protectedId = await createPost(author.id, "protected", {
      visibility: "private",
    });
    const message = await createPost(author.id, "message", {
      visibility: "direct",
    });
    await createPost(stranger.id, "hidden-reply", {
      visibility: "direct",
      replyTargetId: message,
    });
    const reply = await createPost(owner.id, "reply", {
      visibility: "direct",
      replyTargetId: message,
    });
    await db.insert(mentions).values({ accountId: owner.id, postId: message });
    expect(await followers.getPost(owner.id, postUrl("protected"))).toBeNull();
    await db.insert(follows).values({
      iri: "https://hollo.test/follows/mcp-protected-test",
      followerId: owner.id,
      followingId: author.id,
      approved: new Date(),
    });
    expect(await reads.getPost(owner.id, postUrl("protected"))).toBeNull();
    expect(await direct.getPost(owner.id, postUrl("protected"))).toBeNull();
    expect(
      await followers.getTimeline(owner.id, { type: "home" }),
    ).toMatchObject({
      posts: [{ id: protectedId, visibility: "private" }],
    });
    expect(await followers.getPost(owner.id, postUrl("message"))).toBeNull();
    expect(await direct.getPost(stranger.id, postUrl("message"))).toBeNull();
    expect(await direct.getThread(owner.id, postUrl("message"))).toMatchObject({
      post: { id: message, visibility: "direct" },
      replies: [],
    });
    expect(await direct.getThread(owner.id, postUrl("reply"))).toMatchObject({
      post: { id: reply, reply_to: null },
      ancestors: [],
    });
    expect(
      await direct.search(owner.id, { query: "MCP fixtures", type: "posts" }),
    ).toMatchObject({ posts: [] });
    const thread = createMcpLocalReads(() => sql`TRUE`, false, {
      direct: true,
      directThread: true,
      followers: true,
    });
    for (const visibility of ["public", "private"] as const) {
      const rootName = `${visibility}-root`;
      const root = await createPost(author.id, rootName, { visibility });
      await createPost(owner.id, `${visibility}-root-direct-relative`, {
        visibility: "direct",
        replyTargetId: root,
      });
      expect(await thread.getThread(owner.id, postUrl(rootName))).toMatchObject(
        {
          post: { id: root },
          replies: [],
          truncated: false,
        },
      );
    }
  });

  it("reads the stored DM chain from either end only with thread permission", async () => {
    const owner = await createAccount();
    const remote = await createAccount({ username: "correspondent" });
    const messages: Uuid[] = [];
    for (let index = 0; index < 7; index++) {
      const incoming = index % 2 === 0;
      const id = await createPost(
        incoming ? remote.id : owner.id,
        `dm-${index}`,
        {
          visibility: "direct",
          replyTargetId: messages.at(-1),
        },
      );
      if (incoming)
        await db.insert(mentions).values({ postId: id, accountId: owner.id });
      messages.push(id);
    }
    const single = createMcpLocalReads(() => sql`TRUE`, false, {
      direct: true,
    });
    const thread = createMcpLocalReads(() => sql`TRUE`, false, {
      direct: true,
      directThread: true,
    });
    const entries = messages.map((id, index) => ({
      id,
      reply_to: messages[index - 1] ?? null,
    }));
    expect(await thread.getThread(owner.id, postUrl("dm-0"))).toMatchObject({
      ancestors: [],
      post: entries[0],
      replies: entries.slice(1),
      truncated: false,
    });
    expect(await thread.getThread(owner.id, postUrl("dm-6"))).toMatchObject({
      ancestors: entries.slice(0, -1),
      post: entries[6],
      replies: [],
      truncated: false,
    });
    expect(await thread.getThread(owner.id, postUrl("dm-3"))).toMatchObject({
      ancestors: entries.slice(0, 3),
      post: entries[3],
      replies: entries.slice(4),
      truncated: false,
    });
    expect(await single.getThread(owner.id, postUrl("dm-6"))).toMatchObject({
      ancestors: [],
      post: { id: messages[6], reply_to: null },
      replies: [],
      truncated: false,
    });

    await db.delete(mentions).where(eq(mentions.postId, messages[2]));
    expect(await thread.getThread(owner.id, postUrl("dm-0"))).toMatchObject({
      ancestors: [],
      replies: [entries[1]],
      truncated: false,
    });
    expect(await thread.getThread(owner.id, postUrl("dm-6"))).toMatchObject({
      ancestors: [{ ...entries[3], reply_to: null }, ...entries.slice(4, 6)],
      replies: [],
      truncated: false,
    });
  });

  it("reads the opened DM and its replies in a read-only stable snapshot", async () => {
    const owner = await createAccount();
    const root = await createPost(owner.id, "snapshot-root", {
      visibility: "direct",
    });
    const reply = await createPost(owner.id, "snapshot-reply", {
      visibility: "direct",
      replyTargetId: root,
    });
    const reads = createMcpLocalReads(
      () => sql`current_setting('transaction_isolation') = 'repeatable read'
        and current_setting('transaction_read_only') = 'on'`,
      false,
      { direct: true, directThread: true },
    );
    expect(
      await reads.getThread(owner.id, postUrl("snapshot-root")),
    ).toMatchObject({
      post: { id: root },
      replies: [{ id: reply, reply_to: root }],
      truncated: false,
    });
  });

  it("checks every post in mixed visibility paths from a DM", async () => {
    const owner = await createAccount();
    const other = await createAccount({ username: "unrelated" });
    const blocked = await createAccount({ username: "blocked" });
    const muted = await createAccount({ username: "muted" });
    await db.insert(blocks).values({
      accountId: owner.id,
      blockedAccountId: blocked.id,
    });
    await db.insert(mutes).values({
      id: uuidv7(),
      accountId: owner.id,
      mutedAccountId: muted.id,
    });
    await db.insert(follows).values({
      iri: "https://hollo.test/follows/dm",
      followerId: owner.id,
      followingId: other.id,
      approved: new Date(),
    });
    const root = await createPost(owner.id, "thread-dm", {
      visibility: "direct",
    });
    const privatePost = await createPost(other.id, "private-middle", {
      visibility: "private",
      replyTargetId: root,
    });
    const next = await createPost(owner.id, "next-dm", {
      visibility: "direct",
      replyTargetId: privatePost,
    });
    const publicPost = await createPost(other.id, "public-middle", {
      replyTargetId: root,
    });
    const publicNext = await createPost(owner.id, "public-dm", {
      visibility: "direct",
      replyTargetId: publicPost,
    });
    const unlisted = await createPost(other.id, "unlisted-start", {
      visibility: "unlisted",
    });
    await createPost(owner.id, "unlisted-dm", {
      visibility: "direct",
      replyTargetId: unlisted,
    });
    const hiddenEdges: [string, Uuid, Partial<NewPost>][] = [
      ["unaddressed", other.id, {}],
      ["blocked-dm", blocked.id, {}],
      ["muted-dm", muted.id, {}],
      ["suppressed", owner.id, {}],
      ["future-dm", owner.id, { published: new Date(Date.now() + 600_000) }],
      ["shared-dm", owner.id, { sharingId: publicPost }],
    ];
    for (const [name, account, values] of hiddenEdges) {
      const parent = await createPost(account, name, {
        visibility: "direct",
        replyTargetId: values.sharingId == null ? root : null,
        ...values,
      });
      if (account === blocked.id || account === muted.id) {
        await db
          .insert(mentions)
          .values({ postId: parent, accountId: owner.id });
      }
      await createPost(owner.id, `behind-${name}`, {
        visibility: "direct",
        replyTargetId: parent,
      });
    }

    const read = (followers: boolean) =>
      createMcpLocalReads(
        (iri) => sql`${iri} <> ${postUrl("suppressed")}`,
        false,
        { direct: true, directThread: true, followers },
      );
    const legacy = createMcpLocalReads(
      (iri) => sql`${iri} <> ${postUrl("suppressed")}`,
      false,
      { direct: true },
    );
    expect(
      await legacy.getThread(owner.id, postUrl("thread-dm")),
    ).toMatchObject({
      replies: [{ id: publicPost }],
      truncated: false,
    });
    expect(
      await read(true).getThread(owner.id, postUrl("thread-dm")),
    ).toMatchObject({
      replies: [
        ...[privatePost, publicPost].sort().map((id) => ({ id })),
        ...[next, publicNext].sort().map((id) => ({ id })),
      ],
      truncated: false,
    });
    expect(
      await read(false).getThread(owner.id, postUrl("thread-dm")),
    ).toMatchObject({
      replies: [{ id: publicPost }, { id: publicNext }],
    });
    expect(
      await read(true).getThread(owner.id, postUrl("next-dm")),
    ).toMatchObject({
      ancestors: [{ id: root }, { id: privatePost }],
      post: { reply_to: privatePost },
    });
    expect(
      await read(false).getThread(owner.id, postUrl("next-dm")),
    ).toMatchObject({
      ancestors: [],
      post: { reply_to: null },
    });
    for (const name of ["private-middle", "public-middle", "unlisted-start"]) {
      expect(await read(true).getThread(owner.id, postUrl(name))).toMatchObject(
        {
          ancestors: [],
          replies: [],
          post: { reply_to: null },
        },
      );
    }

    await db
      .update(follows)
      .set({ approved: null })
      .where(eq(follows.iri, "https://hollo.test/follows/dm"));
    expect(
      await read(true).getThread(owner.id, postUrl("thread-dm")),
    ).toMatchObject({
      replies: [{ id: publicPost }, { id: publicNext }],
      truncated: false,
    });
    expect(
      await read(true).getThread(owner.id, postUrl("next-dm")),
    ).toMatchObject({
      ancestors: [],
      post: { reply_to: null },
    });
  });

  it("counts only readable DMs beyond both traversal limits", async () => {
    const { id: owner } = await createAccount();
    const { id: other } = await createAccount({ username: "other" });
    const thread = createMcpLocalReads(() => sql`TRUE`, false, {
      direct: true,
      directThread: true,
    });
    const ancestor = await createPost(other, "first", { visibility: "direct" });
    const visible: Uuid[] = [];
    for (let index = 0; index < 32; index++) {
      visible.push(
        await createPost(owner, `ancestor-${index}`, {
          visibility: "direct",
          replyTargetId: visible.at(-1) ?? ancestor,
        }),
      );
    }
    const root = await createPost(owner, "dm-limit", {
      visibility: "direct",
      replyTargetId: visible.at(-1),
    });
    const firstReply = Date.now();
    const replies = Array.from(
      { length: 101 },
      (_, index) =>
        ({
          id: uuidv7(firstReply + index),
          accountId: index === 100 ? other : owner,
          iri: postUrl(`limited-reply-${index}`),
          type: "Note",
          visibility: "direct",
          published: new Date(),
          replyTargetId: root,
          inReplyToIri: postUrl("dm-limit"),
        }) satisfies NewPost,
    );
    await db.insert(posts).values(replies);
    const check = async (truncated: boolean) => {
      const result = await thread.getThread(owner, postUrl("dm-limit"));
      expect(result?.ancestors.map(({ id }) => id)).toEqual(visible);
      expect(result?.ancestors[0].reply_to).toBeNull();
      expect(result?.replies.map(({ id }) => id)).toEqual(
        replies.slice(0, 100).map(({ id }) => id),
      );
      expect(result?.truncated).toBe(truncated);
    };
    await check(false);
    await db.insert(mentions).values({ accountId: owner, postId: ancestor });
    await check(true);
    await db.delete(mentions).where(eq(mentions.postId, ancestor));
    await db
      .insert(mentions)
      .values({ accountId: owner, postId: replies[100].id });
    await check(true);
  });

  it("bounds visible thread traversal and terminates when links form a cycle", async () => {
    const owner = await createAccount();
    const root = await createPost(owner.id, "root");
    const child = await createPost(owner.id, "child", { replyTargetId: root });
    await db
      .update(posts)
      .set({ replyTargetId: child, inReplyToIri: postUrl("child") })
      .where(eq(posts.id, root));
    expect(await reads.getThread(owner.id, postUrl("root"))).toMatchObject({
      ancestors: [{ id: child }],
      replies: [],
      truncated: false,
    });
    await db
      .update(posts)
      .set({ replyTargetId: null, inReplyToIri: null })
      .where(eq(posts.id, root));
    await db.insert(posts).values(
      Array.from({ length: 100 }, (_, index) => ({
        id: uuidv7(),
        accountId: owner.id,
        iri: postUrl(`reply-${index}`),
        type: "Note" as const,
        visibility: "public" as const,
        published: new Date(),
        replyTargetId: root,
        inReplyToIri: postUrl("root"),
      })),
    );
    const finite = await reads.getThread(owner.id, postUrl("root"));
    expect(finite?.replies).toHaveLength(100);
    expect(finite?.truncated).toBe(true);
  });

  it("excludes active mutes but keeps expired ones and projects public fields", async () => {
    const owner = await createAccount();
    const muted = await createAccount({ username: "muted" });
    await db.insert(mutes).values({
      id: uuidv7(),
      accountId: owner.id,
      mutedAccountId: muted.id,
    });
    const id = await createPost(muted.id, "muted");
    expect(await reads.getPost(owner.id, postUrl("muted"))).toBeNull();
    await db
      .update(mutes)
      .set({
        duration: "1 second",
        created: sql`CURRENT_TIMESTAMP - INTERVAL '1 minute'`,
      })
      .where(eq(mutes.accountId, owner.id));
    expect(await reads.getPost(owner.id, postUrl("muted"))).toEqual({
      id,
      iri: postUrl("muted"),
      visibility: "public",
      url: postUrl("muted"),
      author: { id: muted.id, handle: "@muted@hollo.test" },
      title: null,
      summary: null,
      published: expect.any(Date),
      text: "MCP fixtures: muted",
    });
  });

  it("keeps bookmarks and named lists scoped to the credential owner", async () => {
    const owner = await createAccount();
    const other = await createAccount({ username: "other" });
    const first = uuidv7();
    const second = uuidv7();
    const foreign = uuidv7();
    await db.insert(lists).values([
      { id: first, accountOwnerId: owner.id, title: "News" },
      { id: second, accountOwnerId: owner.id, title: "News" },
      { id: foreign, accountOwnerId: other.id, title: "News" },
    ]);
    const post = await createPost(owner.id, "visible");
    const hidden = await createPost(owner.id, "suppressed");
    await db.insert(bookmarks).values([
      { accountOwnerId: owner.id, postId: post },
      { accountOwnerId: owner.id, postId: hidden },
    ]);
    await db.insert(timelinePosts).values([
      { accountId: owner.id, postId: post },
      { accountId: owner.id, postId: hidden },
    ]);
    await db.insert(listPosts).values([
      { listId: first, postId: post },
      { listId: first, postId: hidden },
    ]);
    expect(await reads.listBookmarks(owner.id, { limit: 1 })).toMatchObject({
      posts: [{ id: post }],
      next_cursor: null,
    });
    expect(await reads.listBookmarks(other.id, {})).toEqual({
      posts: [],
      next_cursor: null,
    });
    expect(await reads.getTimeline(owner.id, { type: "home" })).toMatchObject({
      posts: [{ id: post }],
    });
    expect(
      await reads.getTimeline(owner.id, { type: "list", list_name: "News" }),
    ).toMatchObject({
      candidates: [
        { id: first, name: "News" },
        { id: second, name: "News" },
      ],
    });
    expect(
      await createMcpLocalReads(
        (iri) => sql`${iri} <> 'https://hollo.test/posts/suppressed'`,
        true,
      ).getTimeline(owner.id, { type: "list", list_id: first }),
    ).toMatchObject({ posts: [{ id: post }] });
    expect(
      await reads.getTimeline(owner.id, { type: "list", list_id: foreign }),
    ).toBeNull();
  });

  it("applies computed list reply rules and binds cursors to a list", async () => {
    const owner = await createAccount();
    const member = await createAccount({ username: "writer" });
    const localReads = createMcpLocalReads(() => sql`TRUE`, false);
    const first = uuidv7();
    const second = uuidv7();
    await db.insert(lists).values([
      {
        id: first,
        accountOwnerId: owner.id,
        title: "First",
        repliesPolicy: "none",
      },
      { id: second, accountOwnerId: owner.id, title: "Second" },
    ]);
    await db.insert(listMembers).values([
      { listId: first, accountId: member.id },
      { listId: second, accountId: member.id },
    ]);
    const parent = await createPost(member.id, "old");
    const newest = await createPost(member.id, "new");
    await createPost(member.id, "reply", { replyTargetId: parent });
    const result = await localReads.getTimeline(owner.id, {
      type: "list",
      list_id: first,
      limit: 1,
    });
    expect(result).toMatchObject({ posts: [{ id: newest }] });
    const cursor =
      result != null && "next_cursor" in result ? result.next_cursor : null;
    expect(cursor).toBeTruthy();
    await expect(
      localReads.getTimeline(owner.id, {
        type: "list",
        list_id: second,
        cursor: cursor!,
      }),
    ).rejects.toBeInstanceOf(McpReadError);
    expect(
      await localReads.getTimeline(owner.id, {
        type: "list",
        list_id: first,
        cursor: cursor!,
      }),
    ).toMatchObject({ posts: [{ id: parent }], next_cursor: null });
  });

  it("distinguishes materialized and computed home feeds", async () => {
    const owner = await createAccount();
    const inInbox = await createPost(owner.id, "inbox");
    const notInInbox = await createPost(owner.id, "computed-only");
    const other = await createAccount({ username: "unrelated" });
    await createPost(other.id, "other");
    await db
      .insert(timelinePosts)
      .values({ accountId: owner.id, postId: inInbox });
    const inbox = createMcpLocalReads(() => sql`TRUE`, true);
    const computed = createMcpLocalReads(() => sql`TRUE`, false);
    expect(await inbox.getTimeline(owner.id, { type: "home" })).toMatchObject({
      posts: [{ id: inInbox }],
    });
    expect(
      await computed.getTimeline(owner.id, { type: "home" }),
    ).toMatchObject({
      posts: [{ id: notInInbox }, { id: inInbox }],
    });
  });
});
