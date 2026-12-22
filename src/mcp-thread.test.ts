import { preloadedContexts } from "@fedify/vocab-runtime";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase } from "../tests/helpers";
import { createAccount } from "../tests/helpers/oauth";
import { db } from "./db";
import { createMcpDirectReads } from "./mcp-direct-reads";
import { recordMcpPostObservation } from "./mcp-post-observations";
import * as observations from "./mcp-post-observations";
import { createMcpRemoteLoader, McpRemoteLoadError } from "./mcp-remote-loader";
import * as remoteStore from "./mcp-remote-store";
import { createMcpThreadReads } from "./mcp-thread";
import { blocks, mcpPostObservations, mutes, posts } from "./schema";
import { isUuid, uuidv7 } from "./uuid";

const origin = "https://origin.example";
const uri = (name: string) => `${origin}/${name}`;
const root = uri("posts/root");
const actor = uri("users/writer");
const audience = "https://www.w3.org/ns/activitystreams#Public";

function note(id: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    type: "Note",
    attributedTo: actor,
    to: audience,
    published: "2025-01-01T00:00:00Z",
    content: "<p>Public thread post</p>",
    ...fields,
  };
}

function fixture() {
  const documents = new Map<string, Record<string, unknown>>([
    [root, note(root)],
    [
      actor,
      {
        id: actor,
        type: "Person",
        preferredUsername: "writer",
        inbox: `${actor}/inbox`,
      },
    ],
  ]);
  const documentLoader = vi.fn(async (id: string) => {
    const body = documents.get(id);
    if (body == null) throw new McpRemoteLoadError("response", 503, id);
    return {
      documentUrl: id,
      contextUrl: null,
      document: {
        "@context": "https://www.w3.org/ns/activitystreams",
        ...body,
      },
    };
  });
  const webFinger = vi.fn(async (handle: string) => ({
    subject: `acct:${handle}`,
    links: [
      {
        rel: "self",
        type: "application/activity+json",
        href: uri(`users/${handle.split("@")[0]}`),
      },
    ],
  }));
  const contextLoader = vi.fn(async (id: string) => {
    if (!Object.hasOwn(preloadedContexts, id))
      throw new McpRemoteLoadError("size");
    return {
      contextUrl: null,
      document: preloadedContexts[id],
      documentUrl: id,
    };
  });
  const makeLoader = vi.fn((signal: AbortSignal) => ({
    ...createMcpRemoteLoader(signal),
    documentLoader,
    contextLoader,
    webFinger,
  }));
  return {
    documents,
    documentLoader,
    webFinger,
    contextLoader,
    makeLoader,
    direct: createMcpDirectReads(makeLoader),
    getThread: createMcpThreadReads(makeLoader),
  };
}

async function context() {
  return {
    local: new URL("https://hollo.test"),
    owner: (await createAccount()).id,
    signal: new AbortController().signal,
    authorize: async () => true,
  };
}

describe("MCP thread backfill", () => {
  beforeEach(cleanDatabase);

  it("does not fetch remotely for the default local-only read", async () => {
    const f = fixture();
    const ctx = await context();
    expect(await f.getThread(ctx, root)).toBeNull();
    expect(f.makeLoader).not.toHaveBeenCalled();
    await f.direct.getPost(ctx, root);
    f.makeLoader.mockClear();
    expect(await f.getThread(ctx, root)).toMatchObject({
      post: { iri: root },
      backfill: { status: "not_requested", reasons: [] },
    });
    expect(f.makeLoader).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps authorized stored followers-only replies during backfill (remote: %s)",
    async (remote) => {
      const f = fixture();
      const ctx = await context();
      const iri = remote ? root : "https://hollo.test/posts/root";
      let rootId;
      if (remote) {
        rootId = (await f.direct.getPost(ctx, iri))!.post.id;
      } else {
        rootId = uuidv7();
        await db.insert(posts).values({
          id: rootId,
          iri,
          accountId: ctx.owner,
          type: "Note",
          visibility: "public",
          published: new Date(),
        });
      }
      const replyIri = "https://hollo.test/posts/private-reply";
      await db.insert(posts).values({
        id: uuidv7(),
        iri: replyIri,
        accountId: ctx.owner,
        type: "Note",
        visibility: "private",
        published: new Date(),
        replyTargetId: rootId,
        inReplyToIri: iri,
      });
      expect(await f.getThread(ctx, iri, true)).toMatchObject({ replies: [] });
      expect(
        await f.getThread(
          { ...ctx, postPermissions: { followers: true } },
          iri,
          true,
        ),
      ).toMatchObject({
        replies: [{ iri: replyIri, visibility: "private", stored: true }],
      });
      expect(f.documentLoader).not.toHaveBeenCalledWith(replyIri);
    },
  );

  it("persists open ancestors and replies without following protected or unrelated edges", async () => {
    const f = fixture();
    const ctx = await context();
    const parent = uri("posts/parent");
    const child = uri("posts/child");
    const unrelated = uri("posts/unrelated");
    const unlisted = uri("posts/unlisted");
    const protectedReply = uri("posts/protected");
    const list = `${root}/replies`;
    const hiddenList = `${protectedReply}/replies`;
    await f.direct.getPost(ctx, root);
    f.documents.set(root, note(root, { inReplyTo: parent, replies: list }));
    f.documents.set(parent, note(parent));
    f.documents.set(child, note(child, { inReplyTo: root }));
    f.documents.set(unrelated, note(unrelated, { inReplyTo: parent }));
    f.documents.set(
      unlisted,
      note(unlisted, {
        to: [],
        cc: audience,
        inReplyTo: root,
      }),
    );
    f.documents.set(
      protectedReply,
      note(protectedReply, {
        to: actor,
        cc: [],
        inReplyTo: root,
        replies: hiddenList,
      }),
    );
    f.documents.set(list, {
      id: list,
      type: "Collection",
      items: [child, unrelated, unlisted, child, protectedReply],
    });
    const result = await f.getThread(ctx, root, true);
    expect(result).toMatchObject({
      post: { iri: root, reply_to: result?.ancestors[0].id },
      ancestors: [{ iri: parent, stored: true }],
      replies: [
        { iri: child, reply_to: result?.post.id, stored: true },
        {
          iri: unlisted,
          visibility: "unlisted",
          reply_to: result?.post.id,
          stored: true,
        },
      ],
      backfill: { status: "finished", reasons: [] },
    });
    expect(f.documentLoader.mock.calls.flat()).not.toContain(hiddenList);
    expect(
      (await db.select({ iri: posts.iri }).from(posts))
        .map(({ iri }) => iri)
        .sort(),
    ).toEqual([child, parent, root, unlisted].sort());
  });

  it("keeps explicitly requested protected posts and threads local", async () => {
    const f = fixture();
    const withoutScope = await context();
    const ctx = { ...withoutScope, postPermissions: { direct: true } };
    await db.insert(posts).values({
      id: uuidv7(),
      iri: root,
      type: "Note",
      accountId: ctx.owner,
      visibility: "direct",
      published: new Date(),
    });
    expect(await f.direct.getPost(withoutScope, root, true)).toBeNull();
    expect(await f.getThread(withoutScope, root, true)).toBeNull();
    expect(await f.direct.getPost(ctx, root, true)).toMatchObject({
      post: { iri: root, visibility: "direct" },
      stale: false,
    });
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      post: { iri: root, visibility: "direct" },
      backfill: { status: "partial", reasons: ["local_only"] },
    });
    expect(f.makeLoader).not.toHaveBeenCalled();
  });

  it("returns the same stored DM replies with and without requested backfill", async () => {
    const f = fixture();
    const ctx = {
      ...(await context()),
      postPermissions: { direct: true, directThread: true },
    };
    const id = uuidv7();
    const child = uuidv7();
    await db.insert(posts).values([
      {
        id,
        iri: root,
        type: "Note",
        accountId: ctx.owner,
        visibility: "direct",
        published: new Date(),
      },
      {
        id: child,
        iri: uri("posts/dm-child"),
        type: "Note",
        accountId: ctx.owner,
        visibility: "direct",
        published: new Date(),
        replyTargetId: id,
        inReplyToIri: root,
      },
    ]);
    const before = await f.getThread(ctx, root);
    const backfill = await f.getThread(ctx, root, true);
    expect(before).toMatchObject({
      post: { id },
      backfill: { status: "not_requested", reasons: [] },
      replies: [{ id: child, reply_to: id }],
    });
    expect(backfill).toEqual({
      ...before,
      backfill: { status: "partial", reasons: ["local_only"] },
    });
    expect(f.makeLoader).not.toHaveBeenCalled();
  });

  it("reports a collected-only public reply on storage failure", async () => {
    const f = fixture();
    const ctx = await context();
    const child = uri("posts/child");
    const list = `${root}/replies`;
    await f.direct.getPost(ctx, root);
    f.documents.set(root, note(root, { replies: list }));
    f.documents.set(child, note(child, { inReplyTo: root }));
    f.documents.set(list, { id: list, type: "Collection", items: [child] });
    const write = vi
      .spyOn(remoteStore, "saveMcpRemotePost")
      .mockRejectedValueOnce(new Error("Write unavailable"));
    try {
      const result = await f.getThread(ctx, root, true);
      expect(result).toMatchObject({
        replies: [
          {
            id: `iri:${child}`,
            iri: child,
            stored: false,
            reply_to: result?.post.id,
          },
        ],
        backfill: { status: "partial", reasons: ["storage_failed"] },
      });
    } finally {
      write.mockRestore();
    }
    expect(await db.select({ iri: posts.iri }).from(posts)).toEqual([
      { iri: root },
    ]);
  });

  it("returns a verified discovered root as collected-only when its write fails", async () => {
    const f = fixture();
    const ctx = await context();
    const display = uri("entry");
    const list = `${root}/replies`;
    const child = uri("posts/child");
    f.documents.set(display, note(root, { replies: list }));
    f.documents.set(root, note(root, { replies: list }));
    f.documents.set(child, note(child, { inReplyTo: root }));
    f.documents.set(list, { id: list, type: "Collection", items: [child] });
    const write = vi
      .spyOn(remoteStore, "saveMcpRemotePost")
      .mockRejectedValueOnce(new Error("Write unavailable"));
    try {
      expect(await f.getThread(ctx, display, true)).toMatchObject({
        post: { id: `iri:${root}`, iri: root, stored: false },
        replies: [
          { id: `iri:${child}`, stored: false, reply_to: `iri:${root}` },
        ],
        backfill: { status: "partial", reasons: ["storage_failed"] },
      });
    } finally {
      write.mockRestore();
    }
    expect(await db.select({ iri: posts.iri }).from(posts)).toEqual([]);
  });

  it("does not persist a new root as an orphan after its parent's write fails", async () => {
    const f = fixture();
    const ctx = await context();
    const parent = uri("posts/parent");
    f.documents.set(root, note(root, { inReplyTo: parent }));
    f.documents.set(parent, note(parent));
    const write = vi
      .spyOn(remoteStore, "saveMcpRemotePost")
      .mockRejectedValueOnce(new Error("Write unavailable"));
    try {
      expect(await f.getThread(ctx, root, true)).toMatchObject({
        post: { id: `iri:${root}`, stored: false, reply_to: `iri:${parent}` },
        ancestors: [{ id: `iri:${parent}`, stored: false }],
        backfill: { status: "partial", reasons: ["storage_failed"] },
      });
    } finally {
      write.mockRestore();
    }
    expect(await db.select().from(posts)).toEqual([]);
  });

  it("repairs a stored reply after a temporarily unavailable parent is found", async () => {
    const f = fixture();
    const ctx = await context();
    const parent = uri("posts/late-parent");
    f.documents.set(root, note(root, { inReplyTo: parent }));
    const first = await f.getThread(ctx, root, true);
    expect(first).toMatchObject({
      post: { stored: true, reply_to: null },
      ancestors: [],
      backfill: { status: "partial", reasons: ["remote_unavailable"] },
    });
    f.documents.set(parent, note(parent));
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      post: { id: first!.post.id, stored: true },
      ancestors: [{ iri: parent, stored: true }],
    });
    expect(await f.getThread(ctx, root)).toMatchObject({
      post: { id: first!.post.id },
      ancestors: [{ iri: parent }],
    });
  });

  it("does not resolve ambiguous display aliases during collected-only canonical reads", async () => {
    const ctx = await context();
    const f = fixture();
    for (const name of ["first", "second"]) {
      const id = uri(`posts/${name}`);
      f.documents.set(id, note(id, { url: root }));
      await f.direct.getPost(ctx, id);
    }
    const display = uri("entry");
    f.documents.set(display, note(root));
    const write = vi
      .spyOn(remoteStore, "saveMcpRemotePost")
      .mockRejectedValueOnce(new Error("Write unavailable"));
    try {
      expect(await f.getThread(ctx, display, true)).toMatchObject({
        post: { id: `iri:${root}`, iri: root, stored: false },
        backfill: { status: "partial", reasons: ["storage_failed"] },
      });
    } finally {
      write.mockRestore();
    }
    expect(await db.select({ iri: posts.iri }).from(posts)).not.toContainEqual({
      iri: root,
    });
  });

  it("saves discovered ancestors before the root so a later local read keeps the chain", async () => {
    const f = fixture();
    const ctx = await context();
    const nearest = uri("posts/parent");
    const oldest = uri("posts/oldest");
    f.documents.set(root, note(root, { inReplyTo: nearest }));
    f.documents.set(nearest, note(nearest, { inReplyTo: oldest }));
    f.documents.set(oldest, note(oldest));
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      ancestors: [
        { iri: oldest, stored: true },
        { iri: nearest, stored: true },
      ],
      backfill: { status: "finished", reasons: [] },
    });
    expect(await f.getThread(ctx, root)).toMatchObject({
      ancestors: [{ iri: oldest }, { iri: nearest }],
      backfill: { status: "not_requested" },
    });
  });

  it("excludes a denied cached subtree when the suppression write fails", async () => {
    const f = fixture();
    const ctx = await context();
    const hidden = uri("posts/hidden");
    const belowHidden = uri("posts/descendant");
    const sibling = uri("posts/sibling");
    const list = `${root}/replies`;
    f.documents.set(root, note(root, { replies: list }));
    f.documents.set(hidden, note(hidden, { inReplyTo: root }));
    f.documents.set(belowHidden, note(belowHidden, { inReplyTo: hidden }));
    f.documents.set(sibling, note(sibling, { inReplyTo: root }));
    for (const id of [root, hidden, belowHidden, sibling])
      await f.direct.getPost(ctx, id);
    f.documents.set(list, {
      id: list,
      type: "Collection",
      items: [hidden, sibling],
    });
    f.documents.set(hidden, { id: hidden, type: "Tombstone" });
    const write = vi
      .spyOn(observations, "recordMcpPostObservation")
      .mockRejectedValueOnce(new Error("Write unavailable"))
      .mockRejectedValueOnce(new Error("Write unavailable"));
    try {
      expect(await f.getThread(ctx, root, true)).toMatchObject({
        post: { iri: root },
        replies: [{ iri: sibling }],
        backfill: { status: "partial", reasons: ["storage_failed"] },
      });
    } finally {
      write.mockRestore();
    }
    expect(await createMcpThreadReads()(ctx, root)).toMatchObject({
      replies: [{ iri: sibling }],
    });
    expect(await db.select().from(posts)).toHaveLength(4);
  });

  it("stops loading reply collection pages at the shared page cap", async () => {
    const f = fixture();
    const ctx = await context();
    await f.direct.getPost(ctx, root);
    const page = (index: number) => `${root}/replies?page=${index}`;
    f.documents.set(root, note(root, { replies: page(1) }));
    for (let index = 1; index <= 9; index++) {
      f.documents.set(page(index), {
        id: page(index),
        type: "CollectionPage",
        next: page(index + 1),
      });
    }
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      replies: [],
      backfill: { status: "partial", reasons: ["limit"] },
    });
    expect(f.documentLoader.mock.calls.flat()).toContain(page(8));
    expect(f.documentLoader.mock.calls.flat()).not.toContain(page(9));
  });

  it("reports a cyclic reply collection as incomplete", async () => {
    const f = fixture();
    const ctx = await context();
    const page = `${root}/replies`;
    f.documents.set(root, note(root, { replies: page }));
    f.documents.set(page, { id: page, type: "CollectionPage", next: page });
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      backfill: { status: "partial", reasons: ["remote_unavailable"] },
    });
  });

  it("does not flag the post limit for an already attempted reply", async () => {
    const f = fixture();
    const ctx = await context();
    const page = `${root}/replies`;
    const entries = Array.from({ length: 12 }, (_, i) =>
      uri(`posts/other-${i}`),
    );
    for (const id of entries) f.documents.set(id, note(id));
    f.documents.set(root, note(root, { replies: page }));
    f.documents.set(page, {
      id: page,
      type: "Collection",
      items: [...entries, entries[0]],
    });
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      backfill: { status: "finished", reasons: [] },
    });
  });

  it("omits cached reply edges contradicted by the canonical reply", async () => {
    const f = fixture();
    const ctx = await context();
    const child = uri("posts/child");
    const page = `${root}/replies`;
    f.documents.set(child, note(child, { inReplyTo: root }));
    await f.direct.getPost(ctx, root);
    await f.direct.getPost(ctx, child);
    f.documents.set(root, note(root, { replies: page }));
    f.documents.set(page, { id: page, type: "Collection", items: [child] });
    f.documents.set(child, note(child, { inReplyTo: uri("posts/other") }));
    expect(await f.getThread(ctx, root, true)).toMatchObject({ replies: [] });
  });

  it("returns only the connected chain when the remote root has a different parent", async () => {
    const ctx = await context();
    const f = fixture();
    const oldParent = uri("posts/old-parent");
    const newParent = uri("posts/new-parent");
    f.documents.set(oldParent, note(oldParent));
    f.documents.set(newParent, note(newParent));
    await f.direct.getPost(ctx, oldParent);
    f.documents.set(root, note(root, { inReplyTo: oldParent }));
    await f.direct.getPost(ctx, root);
    expect(await f.getThread(ctx, root)).toMatchObject({
      ancestors: [{ iri: oldParent }],
    });
    f.documents.set(root, note(root, { inReplyTo: newParent }));
    const result = await f.getThread(ctx, root, true);
    expect(result).toMatchObject({
      post: { reply_to: result?.ancestors[0].id },
      ancestors: [{ iri: newParent, reply_to: null }],
    });
  });

  it("does not return ancestor-chain members or their subtree again as replies", async () => {
    const f = fixture();
    const ctx = await context();
    const child = uri("posts/child");
    const descendant = uri("posts/descendant");
    f.documents.set(child, note(child, { inReplyTo: root }));
    f.documents.set(descendant, note(descendant, { inReplyTo: child }));
    for (const id of [root, child, descendant]) await f.direct.getPost(ctx, id);
    f.documents.set(root, note(root, { inReplyTo: child }));
    f.documents.set(child, note(child));
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      ancestors: [{ iri: child, reply_to: null }],
      replies: [],
      backfill: { status: "finished", reasons: [] },
    });
  });

  it("charges each rejected reply only once across collection pages", async () => {
    const ctx = await context();
    const f = fixture();
    await f.direct.getPost(ctx, root);
    const page = (index: number) => `${root}/replies?page=${index}`;
    const rejected = [uri("posts/unrelated-a"), uri("posts/unrelated-b")];
    const valid = uri("posts/valid");
    f.documents.set(root, note(root, { replies: page(1) }));
    for (const id of rejected) f.documents.set(id, note(id));
    f.documents.set(valid, note(valid, { inReplyTo: root }));
    for (let index = 1; index <= 7; index++) {
      f.documents.set(page(index), {
        id: page(index),
        type: "CollectionPage",
        ...(index === 7
          ? { items: [valid] }
          : { items: rejected, next: page(index + 1) }),
      });
    }
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      replies: [{ iri: valid }],
      backfill: { status: "finished", reasons: [] },
    });
    for (const id of rejected) {
      expect(
        f.documentLoader.mock.calls.filter(([iri]) => iri === id),
      ).toHaveLength(1);
    }
  });

  it("distinguishes a WebFinger budget limit from an unrelated remote failure", async () => {
    const ctx = await context();
    const f = fixture();
    await f.direct.getPost(ctx, root);
    f.webFinger.mockRejectedValueOnce(new McpRemoteLoadError("requests"));
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      post: { iri: root, stored: true },
      backfill: { status: "partial", reasons: ["limit"] },
    });
  });

  it("reports a collection context budget error once even when JSON-LD wraps it", async () => {
    const ctx = await context();
    const f = fixture();
    await f.direct.getPost(ctx, root);
    const list = `${root}/replies`;
    const extraContext = uri("collection-context");
    f.documents.set(root, note(root, { replies: list }));
    f.documents.set(list, {
      "@context": extraContext,
      id: list,
      type: "Collection",
    });
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      post: { iri: root },
      backfill: { status: "partial", reasons: ["limit"] },
    });
    expect(f.contextLoader.mock.calls.map(([id]) => id)).toContain(
      extraContext,
    );
  });

  it("does not traverse blocked, muted, or already suppressed replies", async () => {
    const ctx = await context();
    const f = fixture();
    const suppressed = uri("posts/suppressed");
    const muted = uri("posts/muted");
    const blocked = uri("posts/blocked");
    const list = `${root}/replies`;
    f.documents.set(root, note(root, { replies: list }));
    f.documents.set(
      suppressed,
      note(suppressed, { inReplyTo: root, replies: `${suppressed}/replies` }),
    );
    await f.direct.getPost(ctx, root);
    await f.direct.getPost(ctx, suppressed);
    await recordMcpPostObservation(suppressed, "2026-01-01T00:00:00Z", true);
    for (const [name, id] of [
      ["muted", muted],
      ["blocked", blocked],
    ]) {
      const actorIri = uri(`users/${name}`);
      f.documents.set(actorIri, {
        id: actorIri,
        type: "Person",
        preferredUsername: name,
        inbox: `${actorIri}/inbox`,
      });
      f.documents.set(
        id,
        note(id, {
          attributedTo: actorIri,
          inReplyTo: root,
          replies: `${id}/replies`,
        }),
      );
      const account = (await f.direct.getAccount(ctx, actorIri))!;
      if (!isUuid(account.id)) throw new Error("Expected a stored account");
      if (name === "muted") {
        await db.insert(mutes).values({
          id: crypto.randomUUID(),
          accountId: ctx.owner,
          mutedAccountId: account.id,
        });
      } else {
        await db
          .insert(blocks)
          .values({ accountId: ctx.owner, blockedAccountId: account.id });
      }
    }
    f.documents.set(list, {
      id: list,
      type: "Collection",
      items: [suppressed, muted, blocked],
    });
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      replies: [],
      backfill: { status: "finished", reasons: [] },
    });
    for (const id of [suppressed, muted, blocked]) {
      expect(f.documentLoader.mock.calls.flat()).not.toContain(`${id}/replies`);
    }
    expect(await db.select().from(mcpPostObservations)).toMatchObject([
      { iri: suppressed, suppressed: true },
    ]);
  });

  it("reports unverified attribution as a partial remote result", async () => {
    const ctx = await context();
    const f = fixture();
    const list = `${root}/replies`;
    const child = uri("posts/unknown-author");
    f.documents.set(root, note(root, { replies: list }));
    f.documents.set(list, { id: list, type: "Collection", items: [child] });
    f.documents.set(
      child,
      note(child, {
        attributedTo: "https://other.example/users/writer",
        inReplyTo: root,
      }),
    );
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      replies: [],
      backfill: { status: "partial", reasons: ["remote_unavailable"] },
    });
  });

  it("treats a cyclic remote ancestry as an invalid relationship instead of a failed write", async () => {
    const ctx = await context();
    const f = fixture();
    const parent = uri("posts/parent");
    f.documents.set(root, note(root, { inReplyTo: parent }));
    f.documents.set(parent, note(parent, { inReplyTo: root }));
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      post: { id: `iri:${root}`, stored: false, reply_to: `iri:${parent}` },
      ancestors: [{ id: `iri:${parent}`, stored: false, reply_to: null }],
      backfill: { status: "partial", reasons: ["remote_unavailable"] },
    });
    expect(await db.select().from(posts)).toEqual([]);
  });

  it("does not persist a cyclic ancestor even when the root is already stored", async () => {
    const ctx = await context();
    const f = fixture();
    await f.direct.getPost(ctx, root);
    const parent = uri("posts/parent");
    f.documents.set(root, note(root, { inReplyTo: parent }));
    f.documents.set(parent, note(parent, { inReplyTo: root }));
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      post: { iri: root, stored: true },
      ancestors: [{ iri: parent, stored: false }],
      backfill: { status: "partial", reasons: ["remote_unavailable"] },
    });
    expect(await db.select({ iri: posts.iri }).from(posts)).toEqual([
      { iri: root },
    ]);
  });

  it("reports conflicting visible identity as partial without returning the incompatible row", async () => {
    const ctx = await context();
    const f = fixture();
    const child = uri("posts/child");
    const list = `${root}/replies`;
    f.documents.set(root, note(root, { replies: list }));
    f.documents.set(child, note(child, { inReplyTo: root }));
    await f.direct.getPost(ctx, root);
    await f.direct.getPost(ctx, child);
    await db
      .update(posts)
      .set({ type: "Question" })
      .where(eq(posts.iri, child));
    f.documents.set(list, { id: list, type: "Collection", items: [child] });
    expect(await f.getThread(ctx, root, true)).toMatchObject({
      replies: [],
      backfill: { status: "partial", reasons: ["remote_unavailable"] },
    });
    expect(
      await db
        .select({ type: posts.type })
        .from(posts)
        .where(eq(posts.iri, child)),
    ).toEqual([{ type: "Question" }]);
  });
});
