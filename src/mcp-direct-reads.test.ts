import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase } from "../tests/helpers";
import { createAccount } from "../tests/helpers/oauth";
import { db } from "./db";
import {
  createMcpDirectReads,
  suppressStoredMcpPost,
} from "./mcp-direct-reads";
import { isMcpPostVisible } from "./mcp-post-observations";
import * as observations from "./mcp-post-observations";
import { createMcpLocalReads } from "./mcp-read";
import { createMcpRemoteLoader, McpRemoteLoadError } from "./mcp-remote-loader";
import { McpRemoteWriteUnauthorized } from "./mcp-remote-write";
import { accounts, blocks, mcpPostObservations, polls, posts } from "./schema";
import { isUuid, uuidv7 } from "./uuid";

const local = new URL("https://hollo.test");
const origin = "https://origin.example";
const author = `${origin}/users/writer`;
const post = `${origin}/posts/1`;
const display = `${origin}/entry/1`;
const publicAudience = "https://www.w3.org/ns/activitystreams#Public";

function fixture() {
  let status: number | null = null;
  let text = "First version";
  let actorFields: Record<string, unknown> = {};
  let postFields: Record<string, unknown> = {};
  let fetchBudget: AbortSignal | undefined;
  const documentLoader = vi.fn(async (iri: string) => {
    if (status != null && iri === post)
      throw new McpRemoteLoadError("response", status, iri);
    return {
      documentUrl: iri,
      contextUrl: null,
      document: {
        "@context": "https://www.w3.org/ns/activitystreams",
        ...(iri === author
          ? {
              id: author,
              type: "Person",
              name: "Writer",
              preferredUsername: "writer",
              inbox: `${author}/inbox`,
              ...actorFields,
            }
          : {
              id: post,
              type: "Note",
              attributedTo: author,
              to: publicAudience,
              published: "2025-01-01T00:00:00Z",
              content: `<p>${text}</p>`,
              url: display,
              ...postFields,
            }),
      },
    };
  });
  const makeLoader = vi.fn((signal: AbortSignal) => ({
    ...createMcpRemoteLoader(signal),
    ...(fetchBudget == null
      ? {}
      : { signal: AbortSignal.any([signal, fetchBudget]) }),
    documentLoader,
    webFinger: vi.fn(async (handle: string) => ({
      subject: `acct:${handle.replace(/^@/, "")}`,
      links: [{ rel: "self", type: "application/activity+json", href: author }],
    })),
  }));
  return {
    reads: createMcpDirectReads(makeLoader),
    makeLoader,
    documentLoader,
    status(value: number | null) {
      status = value;
    },
    setText(value: string) {
      text = value;
    },
    setActorFields(value: Record<string, unknown>) {
      actorFields = value;
    },
    setPostFields(value: Record<string, unknown>) {
      postFields = value;
    },
    setFetchBudget(value: AbortSignal) {
      fetchBudget = value;
    },
  };
}

async function context() {
  return {
    local,
    owner: (await createAccount()).id,
    signal: new AbortController().signal,
    authorize: vi.fn(async () => true),
  };
}

describe("MCP direct reads", () => {
  beforeEach(cleanDatabase);

  it("does not remotely refresh or suppress inaccessible stored protected posts", async () => {
    const viewer = await context();
    const f = fixture();
    expect(await f.reads.getPost(viewer, post)).not.toBeNull();
    await db
      .update(posts)
      .set({ visibility: "private" })
      .where(eq(posts.iri, post));
    const localPost = new URL("/posts/local", local).href;
    await db.insert(posts).values({
      id: uuidv7(),
      iri: localPost,
      accountId: viewer.owner,
      type: "Note",
      visibility: "public",
      published: new Date(),
    });
    f.documentLoader.mockClear();
    f.makeLoader.mockClear();
    const scoped = { ...viewer, postPermissions: { followers: true } };
    expect(await f.reads.getPost(scoped, display, true)).toBeNull();
    expect(f.makeLoader).not.toHaveBeenCalled();
    const unknown = `${origin}/entry/alternate`;
    expect(await f.reads.getPost(scoped, unknown)).toBeNull();
    expect(f.documentLoader.mock.calls.map(([url]) => url)).toEqual([unknown]);
    const observedAt = "2025-01-01T00:00:00Z";
    await suppressStoredMcpPost(scoped, post, observedAt);
    await suppressStoredMcpPost(scoped, localPost, observedAt);
    expect(await db.select().from(mcpPostObservations)).toEqual([]);
  });

  it("keeps local hits local and confirms a remote display URL with its canonical IRI", async () => {
    const context1 = await context();
    const { reads, documentLoader, makeLoader } = fixture();
    expect(
      await reads.getAccount(context1, "@hollo@hollo.test", true),
    ).toMatchObject({
      id: context1.owner,
    });
    expect(makeLoader).not.toHaveBeenCalled();
    const found = await reads.getPost(context1, display);
    expect(found).toMatchObject({
      post: { iri: post, text: "First version" },
      stale: false,
    });
    expect(documentLoader.mock.calls.map(([iri]) => iri)).toEqual([
      display,
      post,
      author,
    ]);
    documentLoader.mockClear();
    expect(await reads.getPost(context1, display)).toEqual(found);
    expect(documentLoader).not.toHaveBeenCalled();
    expect(
      await reads.getAccount(context1, "@writer@origin.example"),
    ).toMatchObject({ iri: author });
  });

  it("returns stale data only for temporary failure and suppresses a confirmed removal", async () => {
    const context1 = await context();
    const f = fixture();
    const original = await f.reads.getPost(context1, post);
    f.status(503);
    expect(await f.reads.getPost(context1, display, true)).toEqual({
      post: original?.post,
      stale: true,
    });
    f.status(404);
    expect(await f.reads.getPost(context1, post, true)).toBeNull();
    expect(await db.select().from(mcpPostObservations)).toEqual([]);
    f.status(410);
    expect(await f.reads.getPost(context1, post, true)).toBeNull();
    expect(await db.select().from(mcpPostObservations)).toMatchObject([
      { iri: post, suppressed: true },
    ]);
    expect(await db.select().from(posts)).toHaveLength(1);
    expect(await f.reads.getPost(context1, post)).toBeNull();

    f.status(null);
    f.setText("Newly public again");
    expect(await f.reads.getPost(context1, post, true)).toMatchObject({
      post: { id: original?.post.id, text: "Newly public again" },
      stale: false,
    });
    expect(await db.select().from(mcpPostObservations)).toMatchObject([
      { iri: post, suppressed: false },
    ]);
    expect(await f.reads.getPost(context1, post)).toMatchObject({
      post: { id: original?.post.id, text: "Newly public again" },
      stale: false,
    });
    const localReads = createMcpLocalReads(isMcpPostVisible);
    expect(
      await localReads.search(context1.owner, {
        query: "First version",
        type: "posts",
      }),
    ).toMatchObject({ posts: [] });
  });

  it("does not expose a resolved post or account excluded by local blocking", async () => {
    const context1 = await context();
    const f = fixture();
    const profile = await f.reads.getAccount(
      context1,
      "@writer@origin.example",
    );
    expect(profile).not.toBeNull();
    if (profile == null || !isUuid(profile.id))
      throw new Error("Expected a stored account");
    await db
      .insert(blocks)
      .values({ accountId: context1.owner, blockedAccountId: profile.id });
    expect(await f.reads.getAccount(context1, author, true)).toBeNull();
    expect(await f.reads.getPost(context1, post)).toBeNull();
  });

  it("returns a verified delegated handle without inserting or bypassing a block", async () => {
    const ctx = await context();
    const f = fixture();
    const delegated = "@writer@profile.example";
    expect(await f.reads.getAccount(ctx, delegated)).toMatchObject({
      id: `iri:${author}`,
      iri: author,
      handle: delegated,
    });
    expect(
      await db.query.accounts.findFirst({ where: { iri: { eq: author } } }),
    ).toBeUndefined();
    const stored = await f.reads.getAccount(ctx, author);
    if (stored == null || !isUuid(stored.id))
      throw new Error("Expected a stored account");
    await db.insert(blocks).values({
      accountId: ctx.owner,
      blockedAccountId: stored.id,
    });
    expect(await f.reads.getAccount(ctx, delegated)).toBeNull();
  });

  it("refreshes existing public polls without replacing stored poll data", async () => {
    const ctx = await context();
    const f = fixture();
    f.setPostFields({ type: "Question" });
    expect(await f.reads.getPost(ctx, post, true)).toBeNull();
    const account = await f.reads.getAccount(ctx, author);
    if (account == null || !isUuid(account.id))
      throw new Error("Expected a stored account");
    const pollId = uuidv7();
    const id = uuidv7();
    await db
      .insert(polls)
      .values({ id: pollId, expires: new Date(), votersCount: 3 });
    await db.insert(posts).values({
      id,
      pollId,
      accountId: account.id,
      iri: post,
      type: "Question",
      visibility: "public",
      published: new Date("2025-01-01"),
    });
    f.setText("Updated poll prompt");
    expect(await f.reads.getPost(ctx, post, true)).toMatchObject({
      post: { id, text: "Updated poll prompt" },
      stale: false,
    });
    f.status(410);
    expect(await f.reads.getPost(ctx, post, true)).toBeNull();
    expect(await db.select().from(mcpPostObservations)).toMatchObject([
      { iri: post, suppressed: true },
    ]);
    f.status(null);
    f.setText("Restored poll prompt");
    expect(await f.reads.getPost(ctx, post, true)).toMatchObject({
      post: { id, text: "Restored poll prompt" },
      stale: false,
    });
    expect(await f.reads.getPost(ctx, post)).toMatchObject({
      post: { id, text: "Restored poll prompt" },
      stale: false,
    });
    expect(await db.select().from(mcpPostObservations)).toMatchObject([
      { iri: post, suppressed: false },
    ]);
    expect(await db.select().from(posts)).toMatchObject([
      { id, pollId, type: "Question" },
    ]);
    expect(await db.select().from(polls)).toMatchObject([
      { id: pollId, votersCount: 3 },
    ]);
  });

  it("refreshes only prepared actor fields and preserves the name when the origin omits it", async () => {
    const context1 = await context();
    const f = fixture();
    const profile = `${origin}/@writer`;
    f.setActorFields({ url: profile });
    expect(await f.reads.getAccount(context1, author)).toMatchObject({
      name: "Writer",
      url: profile,
    });
    f.setActorFields({ name: "   ", summary: "<p>Current bio</p>" });
    expect(await f.reads.getAccount(context1, author, true)).toMatchObject({
      name: "Writer",
      bio: "Current bio",
      url: author,
    });
    f.setActorFields({ inbox: null, name: "Unprepared name" });
    expect(await f.reads.getAccount(context1, author, true)).toBeNull();
    expect(await f.reads.getAccount(context1, author)).toMatchObject({
      name: "Writer",
    });
  });

  it("records a confirmed denial for an exact stored IRI even when the post is hidden", async () => {
    const ctx = await context();
    const f = fixture();
    const stored = (await f.reads.getPost(ctx, post))!;
    await db.insert(blocks).values({
      accountId: ctx.owner,
      blockedAccountId: stored.post.author.id,
    });
    f.status(410);
    f.documentLoader.mockClear();
    expect(await f.reads.getPost(ctx, post, true)).toBeNull();
    expect(f.documentLoader.mock.calls).toEqual([[post]]);
    expect(await db.select().from(mcpPostObservations)).toMatchObject([
      { iri: post, suppressed: true },
    ]);
    expect(await db.select({ id: posts.id }).from(posts)).toEqual([
      { id: stored.post.id },
    ]);
  });

  it("does not use a stale copy after a temporary canonical failure on a newly discovered alias", async () => {
    const ctx = await context();
    const f = fixture();
    expect(await f.reads.getPost(ctx, post)).not.toBeNull();
    f.status(503);
    f.documentLoader.mockClear();
    const discovered = `${origin}/new-display-address`;
    expect(await f.reads.getPost(ctx, discovered)).toBeNull();
    expect(f.documentLoader.mock.calls).toEqual([[discovered], [post]]);
    expect(await db.select().from(mcpPostObservations)).toEqual([]);
  });

  it("rechecks permission after remote fetching and before persistence", async () => {
    const context1 = await context();
    const f = fixture();
    context1.authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(f.reads.getPost(context1, post)).rejects.toBeInstanceOf(
      McpRemoteWriteUnauthorized,
    );
    expect(await db.select().from(posts)).toEqual([]);
  });

  it("ignores cross-origin cached display aliases for both accounts and posts", async () => {
    const ctx = await context();
    const f = fixture();
    const stored = (await f.reads.getPost(ctx, post))!;
    const alias = "https://other.example/entry";
    await db
      .update(posts)
      .set({ url: alias })
      .where(eq(posts.id, stored.post.id));
    await db
      .update(accounts)
      .set({ url: alias })
      .where(eq(accounts.id, stored.post.author.id));
    expect(await f.reads.getPost(ctx, alias)).toBeNull();
    expect(await f.reads.getAccount(ctx, alias)).toBeNull();
  });

  it("records confirmed canonical removal after display discovery even as the fetch budget expires", async () => {
    const ctx = await context();
    const f = fixture();
    expect(await f.reads.getPost(ctx, post)).not.toBeNull();
    const fetchBudget = new AbortController();
    f.setFetchBudget(fetchBudget.signal);
    f.status(410);
    const load = f.documentLoader.getMockImplementation()!;
    let confirmed = false;
    f.documentLoader.mockImplementation(async (iri) => {
      if (iri === post) confirmed = true;
      return await load(iri);
    });
    ctx.authorize.mockImplementation(async () => {
      if (confirmed) fetchBudget.abort();
      return true;
    });
    f.documentLoader.mockClear();
    expect(await f.reads.getPost(ctx, `${origin}/another-display`)).toBeNull();
    expect(f.documentLoader.mock.calls.map(([iri]) => iri)).toEqual([
      `${origin}/another-display`,
      post,
    ]);
    expect(await db.select().from(mcpPostObservations)).toMatchObject([
      { iri: post, suppressed: true },
    ]);
  });

  it("keeps an uncommitted denial hidden and recovers only with newer evidence", async () => {
    const ctx = await context();
    const f = fixture();
    const original = await f.reads.getPost(ctx, post);
    f.status(410);
    const write = vi
      .spyOn(observations, "recordMcpPostObservation")
      .mockRejectedValueOnce(new Error("Write unavailable"))
      .mockRejectedValueOnce(new Error("Write unavailable"));
    try {
      await expect(f.reads.getPost(ctx, post, true)).rejects.toThrow(
        "Write unavailable",
      );
      expect(write).toHaveBeenCalledTimes(2);
    } finally {
      write.mockRestore();
    }
    expect(await db.select().from(mcpPostObservations)).toEqual([]);
    const read = createMcpLocalReads(isMcpPostVisible);
    expect(await read.getPost(ctx.owner, post)).toBeNull();
    expect(
      await read.search(ctx.owner, { query: "First version", type: "posts" }),
    ).toMatchObject({ posts: [] });
    const recovered = fixture();
    recovered.status(503);
    expect(await recovered.reads.getPost(ctx, post, true)).toBeNull();
    expect(await read.getPost(ctx.owner, post)).toBeNull();
    recovered.status(null);
    recovered.setText("Verified replacement");
    expect(await recovered.reads.getPost(ctx, post, true)).toMatchObject({
      post: { id: original?.post.id, text: "Verified replacement" },
    });
    expect(await read.getPost(ctx.owner, post)).toMatchObject({
      text: "Verified replacement",
    });
  });

  it("rolls back persistence on late permission loss inside the write transaction", async () => {
    const ctx = await context();
    const f = fixture();
    for (let step = 0; step < 4; step++)
      ctx.authorize.mockResolvedValueOnce(true);
    ctx.authorize.mockResolvedValueOnce(false);
    await expect(f.reads.getPost(ctx, post)).rejects.toBeInstanceOf(
      McpRemoteWriteUnauthorized,
    );
    expect(await db.select().from(posts)).toEqual([]);
    expect(await db.select({ id: accounts.id }).from(accounts)).toEqual([
      { id: ctx.owner },
    ]);
  });

  it("rechecks permission before returning a stale post", async () => {
    const ctx = await context();
    const f = fixture();
    expect(await f.reads.getPost(ctx, post)).not.toBeNull();
    f.status(503);
    ctx.authorize
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    await expect(f.reads.getPost(ctx, display, true)).rejects.toBeInstanceOf(
      McpRemoteWriteUnauthorized,
    );
  });

  it("does not return a refreshed version outside the publication window", async () => {
    const ctx = await context();
    const f = fixture();
    expect(await f.reads.getPost(ctx, post)).not.toBeNull();
    f.setPostFields({
      published: new Date(Date.now() + 30 * 60_000).toISOString(),
    });
    f.documentLoader.mockClear();
    expect(await f.reads.getPost(ctx, display, true)).toBeNull();
    expect(f.documentLoader.mock.calls[0]).toEqual([post]);
  });

  it("does not restore visibility from older in-flight public evidence", async () => {
    const ctx = await context();
    const f = fixture();
    expect(await f.reads.getPost(ctx, post)).not.toBeNull();
    const newer = fixture();
    newer.status(410);
    const requestStarted = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const read = f.documentLoader.getMockImplementation()!;
    f.documentLoader.mockImplementationOnce(async (iri) => {
      requestStarted.resolve();
      await resume.promise;
      return await read(iri);
    });
    const oldObservation = f.reads.getPost(ctx, post, true);
    await requestStarted.promise;
    try {
      expect(await newer.reads.getPost(ctx, post, true)).toBeNull();
    } finally {
      resume.resolve();
    }
    expect(await oldObservation).toBeNull();
    expect(await db.select().from(mcpPostObservations)).toMatchObject([
      { suppressed: true },
    ]);
  });
});
