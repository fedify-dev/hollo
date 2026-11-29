import * as vocab from "@fedify/vocab";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { cleanDatabase } from "../tests/helpers";
import { createAccount } from "../tests/helpers/oauth";
import { db } from "./db";
import { toTemporalInstant } from "./federation/date";
import { recordMcpPostObservation } from "./mcp-post-observations";
import {
  McpRemoteStoreConflict,
  prepareMcpRemoteAccount,
  prepareMcpRemotePost,
  saveMcpRemotePost,
} from "./mcp-remote-store";
import { writePreparedMcpRemote } from "./mcp-remote-write";
import { accounts, posts } from "./schema";

const local = new URL("https://hollo.example");
const origin = "https://origin.example";
const followers = new URL(`${origin}/users/writer/followers`);
const actor = new vocab.Person({
  id: new URL(`${origin}/users/writer`),
  preferredUsername: "writer",
  inbox: new URL(`${origin}/users/writer/inbox`),
  followers,
});
const handle = "@writer@origin.example";
const root = new URL(`${origin}/posts/root`);

function prepare(name: string, replyTarget?: URL) {
  const object = new vocab.Note({
    id: new URL(`${origin}/posts/${name}`),
    attribution: actor.id,
    to: vocab.PUBLIC_COLLECTION,
    content: `<p>${name}</p>`,
    replyTarget,
  });
  return prepareMcpRemotePost(local, object, actor, handle)!;
}

function save(prepared: ReturnType<typeof prepare>) {
  return writePreparedMcpRemote(
    new AbortController().signal,
    async () => true,
    (tx) => saveMcpRemotePost(tx, prepared),
  );
}

describe("MCP remote persistence", () => {
  beforeEach(cleanDatabase);

  it("atomically stores public objects and returns the existing identity without updating it", async () => {
    const first = prepare("root");
    const inserted = await save(first);
    expect(
      await save({
        ...first,
        post: { ...first.post, contentHtml: "<p>different</p>" },
      }),
    ).toEqual(inserted);
    expect(await db.select().from(posts)).toMatchObject([
      { id: inserted.id, contentHtml: "<p>root</p>", visibility: "public" },
    ]);
    expect(await db.select().from(accounts)).toMatchObject([
      { iri: actor.id?.href, handle },
    ]);
  });

  it("keeps new reply links within persisted, visible parents", async () => {
    const parent = await save(prepare("root"));
    const child = await save(prepare("child", root));
    await recordMcpPostObservation(root.href, "2026-01-01T00:00:00Z", true);
    const another = await save(prepare("another", root));
    const [linked] = await db
      .select()
      .from(posts)
      .where(eq(posts.id, child.id));
    const [detached] = await db
      .select()
      .from(posts)
      .where(eq(posts.id, another.id));
    expect(linked.replyTargetId).toBe(parent.id);
    expect(detached.replyTargetId).toBeNull();
  });

  it("cannot close a cycle through two concurrent edge repairs", async () => {
    const iri = (name: string) => new URL(`${origin}/posts/${name}`);
    const a = await save(prepare("a"));
    const c = await save(prepare("c"));
    const b = await save(prepare("b", iri("c")));
    const d = await save(prepare("d", iri("a")));

    const firstWrote = Promise.withResolvers<number>();
    const secondStarted = Promise.withResolvers<void>();
    const first = db.transaction(async (tx) => {
      await saveMcpRemotePost(tx, prepare("a", iri("b")));
      const [backend] = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );
      firstWrote.resolve(backend.pid);
      await secondStarted.promise;
    });
    const second = db.transaction(async (tx) => {
      const pid = await firstWrote.promise;
      try {
        const [lock] = await tx.execute<{ held: boolean }>(sql`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE pid = ${pid} AND locktype = 'advisory' AND granted
          ) AS held
        `);
        expect(lock.held).toBe(true);
      } finally {
        secondStarted.resolve();
      }
      await saveMcpRemotePost(tx, prepare("c", iri("d")));
    });
    await Promise.all([first, second]);

    const links = new Map(
      (
        await db
          .select({ id: posts.id, parent: posts.replyTargetId })
          .from(posts)
      ).map(({ id, parent }) => [id, parent]),
    );
    expect(links.get(a.id)).toBe(b.id);
    expect(links.get(b.id)).toBe(c.id);
    expect(links.get(c.id)).toBeNull();
    expect(links.get(d.id)).toBe(a.id);
  });

  it("stores an unlisted parent without promoting its visibility", async () => {
    const unlisted = new vocab.Note({
      id: root,
      attribution: actor.id,
      cc: vocab.PUBLIC_COLLECTION,
    });
    const parent = await save(
      prepareMcpRemotePost(local, unlisted, actor, handle)!,
    );
    const child = await save(prepare("child", root));
    expect(
      await db
        .select({ reply: posts.replyTargetId, visibility: posts.visibility })
        .from(posts)
        .where(eq(posts.id, parent.id)),
    ).toEqual([{ reply: null, visibility: "unlisted" }]);
    expect(
      await db
        .select({ reply: posts.replyTargetId })
        .from(posts)
        .where(eq(posts.id, child.id)),
    ).toEqual([{ reply: parent.id }]);
  });

  it("keeps a stored handle bound to its original actor", async () => {
    await save(prepare("root"));
    const claimant = new vocab.Person({
      id: new URL(`${origin}/users/another-writer`),
      preferredUsername: "writer",
      inbox: new URL(`${origin}/users/another-writer/inbox`),
    });
    const another = new vocab.Note({
      id: new URL(`${origin}/posts/another`),
      attribution: claimant.id,
      to: vocab.PUBLIC_COLLECTION,
    });
    const prepared = prepareMcpRemotePost(local, another, claimant, handle)!;
    await expect(save(prepared)).rejects.toBeInstanceOf(McpRemoteStoreConflict);
    expect(await db.select({ iri: accounts.iri }).from(accounts)).toEqual([
      { iri: actor.id?.href },
    ]);
    expect(await db.select({ iri: posts.iri }).from(posts)).toEqual([
      { iri: root.href },
    ]);
  });

  it("projects an Article, sanitizes HTML, and drops unsupported display URLs", () => {
    const object = new vocab.Article({
      id: root,
      attribution: actor.id,
      to: vocab.PUBLIC_COLLECTION,
      name: "  Article title ",
      content: "<p>Article content</p><marquee>Decoration</marquee>",
      url: new URL("http://origin.example/entry"),
    });
    const prepared = prepareMcpRemotePost(local, object, actor, handle);
    expect(prepared?.post).toMatchObject({
      type: "Article",
      name: "Article title",
      url: undefined,
    });
    expect(prepared?.post.contentHtml).toContain("<p>Article content</p>");
    expect(prepared?.post.contentHtml).not.toContain("<marquee>");
  });

  it("ignores timestamps far in the future", () => {
    const object = new vocab.Note({
      id: root,
      attribution: actor.id,
      to: vocab.PUBLIC_COLLECTION,
      published: toTemporalInstant(new Date(Date.now() + 24 * 60 * 60 * 1000)),
    });
    expect(prepareMcpRemotePost(local, object, actor, handle)).toBeNull();
  });

  it("assigns IDs by publication time even when older posts arrive later", async () => {
    const recent = prepare("recent");
    const older = prepare("older");
    const recentPost = await save({
      ...recent,
      post: { ...recent.post, published: new Date("2025-01-01") },
    });
    const olderPost = await save({
      ...older,
      post: { ...older.post, published: new Date("2020-01-01") },
    });
    const updatedOnly = prepare("updated-only");
    const updatedPost = await save({
      ...updatedOnly,
      post: { ...updatedOnly.post, updated: new Date("2023-01-01") },
    });
    expect([olderPost.id, updatedPost.id, recentPost.id]).toEqual(
      [recentPost.id, olderPost.id, updatedPost.id].sort(),
    );
  });

  it("allows public quoting only when the remote policy explicitly allows it", async () => {
    function prepareQuoted(name: string, approvals?: URL[]) {
      const object = new vocab.Note({
        id: new URL(`${origin}/posts/${name}`),
        attribution: actor.id,
        to: vocab.PUBLIC_COLLECTION,
        interactionPolicy:
          approvals == null
            ? null
            : new vocab.InteractionPolicy({
                canQuote: new vocab.InteractionRule({
                  automaticApprovals: approvals,
                }),
              }),
      });
      return prepareMcpRemotePost(local, object, actor, handle)!;
    }
    const restricted = await save(prepareQuoted("restricted", []));
    const unknown = await save(prepareQuoted("unknown"));
    const authorized = await save(
      prepareQuoted("authorized", [vocab.PUBLIC_COLLECTION]),
    );
    const followersOnly = await save(prepareQuoted("followers", [followers]));
    const differentCollection = await save(
      prepareQuoted("different", [
        new URL(`${origin}/users/someone-else/followers`),
      ]),
    );
    expect(
      await db
        .select({ id: posts.id, policy: posts.quoteApprovalPolicy })
        .from(posts),
    ).toEqual(
      expect.arrayContaining([
        { id: restricted.id, policy: "nobody" },
        { id: unknown.id, policy: "nobody" },
        { id: authorized.id, policy: "public" },
        { id: followersOnly.id, policy: "followers" },
        { id: differentCollection.id, policy: "nobody" },
      ]),
    );
  });

  it("does not write objects for the local origin or an already stored local owner", async () => {
    expect(prepareMcpRemoteAccount(new URL(origin), actor, handle)).toBeNull();
    const owner = await createAccount();
    const prepared = prepare("root");
    await db
      .update(accounts)
      .set({ iri: prepared.account.iri })
      .where(eq(accounts.id, owner.id));
    await expect(save(prepared)).rejects.toBeInstanceOf(McpRemoteStoreConflict);
    expect(await db.select().from(posts)).toEqual([]);
  });

  it("does not return or reassign an existing post with a different author", async () => {
    const prepared = prepare("root");
    const post = await save(prepared);
    const owner = await createAccount();
    await db
      .update(posts)
      .set({ accountId: owner.id })
      .where(eq(posts.id, post.id));
    await expect(save(prepared)).rejects.toBeInstanceOf(McpRemoteStoreConflict);
    expect(await db.select({ author: posts.accountId }).from(posts)).toEqual([
      { author: owner.id },
    ]);
  });

  it("does not reuse a post of another type or a boost for a matching IRI", async () => {
    const prepared = prepare("root");
    const original = await save(prepared);
    const other = await save(prepare("other"));
    await db
      .update(posts)
      .set({ type: "Question" })
      .where(eq(posts.id, original.id));
    await expect(save(prepared)).rejects.toBeInstanceOf(McpRemoteStoreConflict);
    await db
      .update(posts)
      .set({ type: "Note", sharingId: other.id })
      .where(eq(posts.id, original.id));
    await expect(save(prepared)).rejects.toBeInstanceOf(McpRemoteStoreConflict);
    expect(
      await db
        .select({ sharing: posts.sharingId })
        .from(posts)
        .where(eq(posts.id, original.id)),
    ).toEqual([{ sharing: other.id }]);
  });

  it("rejects non-public and differently attributed objects and unconfirmed handle slots", () => {
    const nonPublic = new vocab.Note({
      id: root,
      attribution: actor.id,
      to: followers,
    });
    const other = new vocab.Note({
      id: root,
      attribution: new URL(`${origin}/users/other`),
      to: vocab.PUBLIC_COLLECTION,
    });
    expect(prepareMcpRemotePost(local, nonPublic, actor, handle)).toBeNull();
    expect(prepareMcpRemotePost(local, other, actor, handle)).toBeNull();
    expect(
      prepareMcpRemoteAccount(local, actor, "@writer@other.example"),
    ).toBeNull();
  });

  it("does not replace an existing row's visibility with fetched visibility", async () => {
    const prepared = prepare("root");
    const row = await save(prepared);
    await db
      .update(posts)
      .set({ visibility: "unlisted" })
      .where(eq(posts.id, row.id));
    await expect(save(prepared)).rejects.toBeInstanceOf(McpRemoteStoreConflict);
    expect(await db.select().from(posts)).toMatchObject([
      { id: row.id, visibility: "unlisted" },
    ]);
  });
});
