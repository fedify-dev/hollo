import type { InboxContext } from "@fedify/fedify";
import {
  Announce,
  Note,
  Person,
  PUBLIC_COLLECTION,
  type RemoteDocument,
  Tombstone,
} from "@fedify/vocab";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase } from "../../tests/helpers";
import { createAccount } from "../../tests/helpers/oauth";
import db from "../db";
import {
  accounts,
  follows,
  instances,
  posts,
  timelinePosts,
  listMembers,
  listPosts,
  lists,
  mutes,
} from "../schema";
import type { Uuid } from "../uuid";
import { onPostShared } from "./inbox";
import { persistPost, persistSharingPost } from "./post";

async function seedRemoteAccount(username: string) {
  const id = crypto.randomUUID() as Uuid;
  const iri = `https://remote.test/@${username}`;
  await db
    .insert(instances)
    .values({
      host: "remote.test",
      software: "mastodon",
      softwareVersion: null,
    })
    .onConflictDoNothing();
  await db.insert(accounts).values({
    id,
    iri,
    type: "Person",
    name: username,
    handle: `@${username}@remote.test`,
    bioHtml: "",
    emojis: {},
    fieldHtmls: {},
    aliases: [],
    protected: false,
    inboxUrl: `${iri}/inbox`,
    followersUrl: `${iri}/followers`,
    sharedInboxUrl: "https://remote.test/inbox",
    featuredUrl: `${iri}/featured`,
    instanceHost: "remote.test",
    published: new Date(),
  });
  const account = await db.query.accounts.findFirst({
    where: eq(accounts.id, id),
    with: { owner: true },
  });
  if (account == null) throw new Error("Failed to seed remote account");
  return account;
}

function createPerson(account: {
  handle: string;
  iri: string;
  followersUrl: string | null;
}) {
  return new Person({
    id: new URL(account.iri),
    name: account.handle,
    inbox: new URL(`${account.iri}/inbox`),
    followers:
      account.followersUrl == null ? null : new URL(account.followersUrl),
  });
}

function createAnnounce(id: string, actor: Person, object: string | Note) {
  return new Announce({
    id: new URL(id),
    actor,
    object: typeof object === "string" ? new URL(object) : object,
    to: PUBLIC_COLLECTION,
  });
}

function createCtx() {
  const forwardActivity = vi.fn(async () => undefined);
  const ctx = {
    origin: "https://hollo.test",
    parseUri: () => null,
    forwardActivity,
  } as unknown as InboxContext<void>;
  return { ctx, forwardActivity };
}

async function seedShareScenario(options: { authorHost?: string } = {}) {
  const authorHost = options.authorHost ?? "remote.test";
  const owner = await createAccount({ username: "hollo" });
  const author = await seedRemoteAccountOn(authorHost, "author");
  const sharer = await seedRemoteAccount("sharer");
  await db.insert(follows).values({
    iri: `https://hollo.test/@hollo#follows/${sharer.id}`,
    followingId: sharer.id,
    followerId: owner.id as Uuid,
    approved: new Date(),
    shares: true,
    notify: false,
  });
  const originalPostId = crypto.randomUUID() as Uuid;
  const originalPostIri = `${author.iri}/posts/1`;
  await db.insert(posts).values({
    id: originalPostId,
    iri: originalPostIri,
    type: "Note",
    accountId: author.id,
    visibility: "public",
    contentHtml: "<p>Shared once</p>",
    content: "Shared once",
    tags: {},
    emojis: {},
    sensitive: false,
    published: new Date(),
    updated: new Date(),
  });
  return {
    actor: createPerson(sharer),
    object: new Note({ id: new URL(originalPostIri) }),
    originalPostId,
    originalPostIri,
    sharer,
  };
}

async function seedRemoteAccountOn(host: string, username: string) {
  const id = crypto.randomUUID() as Uuid;
  const iri = `https://${host}/@${username}`;
  await db
    .insert(instances)
    .values({
      host,
      software: "mastodon",
      softwareVersion: null,
    })
    .onConflictDoNothing();
  await db.insert(accounts).values({
    id,
    iri,
    type: "Person",
    name: username,
    handle: `@${username}@${host}`,
    bioHtml: "",
    emojis: {},
    fieldHtmls: {},
    aliases: [],
    protected: false,
    inboxUrl: `${iri}/inbox`,
    followersUrl: `${iri}/followers`,
    sharedInboxUrl: `https://${host}/inbox`,
    featuredUrl: `${iri}/featured`,
    instanceHost: host,
    published: new Date(),
  });
  const account = await db.query.accounts.findFirst({
    where: eq(accounts.id, id),
    with: { owner: true },
  });
  if (account == null) throw new Error("Failed to seed remote account");
  return account;
}

async function seedLocalPostShareScenario() {
  const author = await createAccount({ username: "hollo" });
  const sharer = await seedRemoteAccount("sharer");
  const originalPostId = crypto.randomUUID() as Uuid;
  const originalPostIri = `https://hollo.test/@hollo/${originalPostId}`;
  await db.insert(posts).values({
    id: originalPostId,
    iri: originalPostIri,
    type: "Note",
    accountId: author.id as Uuid,
    visibility: "public",
    contentHtml: "<p>Local post</p>",
    content: "Local post",
    tags: {},
    emojis: {},
    sensitive: false,
    published: new Date(),
    updated: new Date(),
  });
  return {
    actor: createPerson(sharer),
    object: new Note({ id: new URL(originalPostIri) }),
    originalPostIri,
  };
}

describe("persistSharingPost", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  it("returns an existing share when the same actor announces the same post with another IRI", async () => {
    expect.assertions(5);
    const { actor, object, originalPostId, originalPostIri, sharer } =
      await seedShareScenario();

    const first = await persistSharingPost(
      db,
      createAnnounce(
        "https://remote.test/@sharer/announces/1",
        actor,
        originalPostIri,
      ),
      object,
      "https://hollo.test",
      { account: sharer },
    );
    const second = await persistSharingPost(
      db,
      createAnnounce(
        "https://remote.test/@sharer/announces/2",
        actor,
        originalPostIri,
      ),
      object,
      "https://hollo.test",
      { account: sharer },
    );

    const sharingPosts = await db.query.posts.findMany({
      where: and(
        eq(posts.accountId, sharer.id),
        eq(posts.sharingId, originalPostId),
      ),
    });
    const timelineRows = await db.query.timelinePosts.findMany({
      where: eq(timelinePosts.postId, first!.id),
    });
    const originalPost = await db.query.posts.findFirst({
      where: eq(posts.id, originalPostId),
    });
    expect(first).not.toBeNull();
    expect(second?.id).toBe(first?.id);
    expect(sharingPosts).toHaveLength(1);
    expect(timelineRows).toHaveLength(1);
    expect(originalPost?.sharesCount).toBe(1);
  });

  it("handles concurrent duplicate announces atomically", async () => {
    expect.assertions(5);
    const { actor, object, originalPostId, originalPostIri, sharer } =
      await seedShareScenario();

    const [first, second] = await Promise.all([
      persistSharingPost(
        db,
        createAnnounce(
          "https://remote.test/@sharer/announces/1",
          actor,
          originalPostIri,
        ),
        object,
        "https://hollo.test",
        { account: sharer },
      ),
      persistSharingPost(
        db,
        createAnnounce(
          "https://remote.test/@sharer/announces/2",
          actor,
          originalPostIri,
        ),
        object,
        "https://hollo.test",
        { account: sharer },
      ),
    ]);

    const sharingPosts = await db.query.posts.findMany({
      where: and(
        eq(posts.accountId, sharer.id),
        eq(posts.sharingId, originalPostId),
      ),
    });
    const timelineRows = await db.query.timelinePosts.findMany({
      where: eq(timelinePosts.postId, first!.id),
    });
    const originalPost = await db.query.posts.findFirst({
      where: eq(posts.id, originalPostId),
    });
    expect(first).not.toBeNull();
    expect(second?.id).toBe(first?.id);
    expect(sharingPosts).toHaveLength(1);
    expect(timelineRows).toHaveLength(1);
    expect(originalPost?.sharesCount).toBe(1);
  });

  it("does not forward duplicate announces for a local post", async () => {
    expect.assertions(1);
    const { actor, object } = await seedLocalPostShareScenario();
    const { ctx, forwardActivity } = createCtx();

    await onPostShared(
      ctx,
      createAnnounce("https://remote.test/@sharer/announces/1", actor, object),
    );
    await onPostShared(
      ctx,
      createAnnounce("https://remote.test/@sharer/announces/2", actor, object),
    );

    expect(forwardActivity).toHaveBeenCalledOnce();
  });

  it("refuses to first-materialize a new post whose attribution claims a different origin", async () => {
    expect.assertions(2);
    // Sharer is on remote.test. The announce embeds a brand-new Note
    // hosted on remote.test (matching the announcer's origin) but the
    // attribution names an actor on victim.test. Without validation,
    // persistPost would dereference victim.test for the attribution
    // and cache the forged content as victim.test/@author's post.
    const sharer = await seedRemoteAccount("sharer");
    const forgedIri = "https://remote.test/@sharer/posts/forged";
    const forgedObject = new Note({
      id: new URL(forgedIri),
      attribution: new Person({
        id: new URL("https://victim.test/@author"),
      }),
      content: "<p>masquerade</p>",
      to: PUBLIC_COLLECTION,
    });

    const share = await persistSharingPost(
      db,
      createAnnounce(
        "https://remote.test/@sharer/announces/forge",
        createPerson(sharer),
        forgedObject,
      ),
      forgedObject,
      "https://hollo.test",
      { account: sharer },
    );

    const inserted = await db.query.posts.findFirst({
      where: eq(posts.iri, forgedIri),
    });
    expect(share).toBeNull();
    expect(inserted).toBeUndefined();
  });

  it("ignores embedded content from a cross-origin announce for a known post", async () => {
    expect.assertions(3);
    // Sharer is on remote.test, author/post are on victim.test (different
    // origin). The embedded Note carries a hijacked body for the known
    // post IRI; the canonical row in the DB must win.
    const { actor, originalPostId, originalPostIri, sharer } =
      await seedShareScenario({ authorHost: "victim.test" });

    const forgedObject = new Note({
      id: new URL(originalPostIri),
      content: "<p>HIJACKED</p>",
      to: PUBLIC_COLLECTION,
    });

    const share = await persistSharingPost(
      db,
      createAnnounce(
        "https://remote.test/@sharer/announces/1",
        actor,
        forgedObject,
      ),
      forgedObject,
      "https://hollo.test",
      { account: sharer },
    );

    const original = await db.query.posts.findFirst({
      where: eq(posts.id, originalPostId),
    });
    expect(share).not.toBeNull();
    // The original post must keep its canonical content, not the
    // attacker-supplied "HIJACKED" version.
    expect(original?.content).toBe("Shared once");
    expect(original?.contentHtml).toBe("<p>Shared once</p>");
  });
});

describe("persistPost", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  it("stores the local ID and canonical IRI for a reply", async () => {
    const author = await seedRemoteAccount("author");
    const parentId = crypto.randomUUID() as Uuid;
    const parentIri = `https://remote.test/notes/${parentId}`;
    await db.insert(posts).values({
      id: parentId,
      iri: parentIri,
      accountId: author.id,
      type: "Note",
      visibility: "public",
    });
    const loader = vi.fn(async () => {
      throw new Error("Unexpected document request");
    });
    const reply = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/notes/reply"),
        attribution: createPerson(author),
        replyTarget: new URL(parentIri),
        to: PUBLIC_COLLECTION,
      }),
      "https://hollo.test",
      { account: author, documentLoader: loader },
    );

    expect(reply).toMatchObject({
      replyTargetId: parentId,
      inReplyToIri: parentIri,
    });
    expect(loader).not.toHaveBeenCalled();
  });

  it("retains a declared IRI when the returned parent is not a post", async () => {
    const author = await seedRemoteAccount("author");
    const parent = new URL("https://remote.test/notes/unsupported");
    const reply = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/notes/unlinked"),
        attribution: createPerson(author),
        replyTarget: new Tombstone({ id: parent }),
        to: PUBLIC_COLLECTION,
      }),
      "https://hollo.test",
      { account: author },
    );

    expect(reply).toMatchObject({
      replyTargetId: null,
      inReplyToIri: parent.href,
    });
  });

  it("updates materialized timeline memberships when a post changes its reply target", async () => {
    const owner = await createAccount();
    const author = await seedRemoteAccount("author");
    await db.insert(follows).values({
      iri: "https://hollo.test/follows/remote-author",
      followingId: author.id,
      followerId: owner.id,
      approved: new Date(),
    });
    const listId = crypto.randomUUID() as Uuid;
    await db.insert(lists).values({
      id: listId,
      accountOwnerId: owner.id,
      title: "Remote authors",
      repliesPolicy: "list",
    });
    await db.insert(listMembers).values({ listId, accountId: author.id });
    const note = new Note({
      id: new URL("https://remote.test/notes/changing-target"),
      attribution: createPerson(author),
      to: PUBLIC_COLLECTION,
    });
    const persist = (object: Note) =>
      persistPost(db, object, "https://hollo.test", { account: author });
    const post = await persist(note);
    expect(post).not.toBeNull();
    const where = and(
      eq(timelinePosts.postId, post!.id),
      eq(timelinePosts.accountId, owner.id),
    );
    const listWhere = and(
      eq(listPosts.listId, listId),
      eq(listPosts.postId, post!.id),
    );
    expect(await db.query.timelinePosts.findFirst({ where })).toBeDefined();
    expect(
      await db.query.listPosts.findFirst({ where: listWhere }),
    ).toBeDefined();

    const parent = new Tombstone({
      id: new URL("https://remote.test/notes/gone"),
    });
    await persist(note.clone({ replyTarget: parent }));
    expect(await db.query.timelinePosts.findFirst({ where })).toBeUndefined();
    expect(
      await db.query.listPosts.findFirst({ where: listWhere }),
    ).toBeUndefined();

    await persist(note);
    expect(await db.query.timelinePosts.findFirst({ where })).toBeDefined();
    expect(
      await db.query.listPosts.findFirst({ where: listWhere }),
    ).toBeDefined();

    const parentAuthor = await seedRemoteAccount("unfollowed-parent-author");
    const parentId = crypto.randomUUID() as Uuid;
    const parentIri = new URL("https://remote.test/notes/unfollowed-parent");
    await db.insert(posts).values({
      id: parentId,
      iri: parentIri.href,
      accountId: parentAuthor.id,
      type: "Note",
      visibility: "public",
    });
    const reply = note.clone({ replyTarget: parentIri });
    await expect(
      persistPost(
        db,
        reply.clone({
          attachments: [new URL("https://remote.test/attachments/unavailable")],
        }),
        "https://hollo.test",
        {
          account: author,
          documentLoader: async () => {
            throw new Error("Attachment is unavailable");
          },
        },
      ),
    ).rejects.toThrow("Attachment is unavailable");
    expect(
      await db.query.posts.findFirst({ where: eq(posts.id, post!.id) }),
    ).toMatchObject({ replyTargetId: parentId });

    await persist(reply);
    expect(await db.query.timelinePosts.findFirst({ where })).toBeUndefined();
    expect(
      await db.query.listPosts.findFirst({ where: listWhere }),
    ).toBeUndefined();

    await db.insert(follows).values({
      iri: "https://hollo.test/follows/parent-author",
      followingId: parentAuthor.id,
      followerId: owner.id,
      approved: new Date(),
    });
    await db.insert(listMembers).values({ listId, accountId: parentAuthor.id });
    await persist(reply);
    for (const account of [parentAuthor, author]) {
      const muteId = crypto.randomUUID() as Uuid;
      await db.insert(mutes).values({
        id: muteId,
        accountId: owner.id,
        mutedAccountId: account.id,
      });
      await persist(reply);
      expect(await db.query.timelinePosts.findFirst({ where })).toBeDefined();
      expect(
        await db.query.listPosts.findFirst({ where: listWhere }),
      ).toBeDefined();
      await db.delete(mutes).where(eq(mutes.id, muteId));
    }
  });

  it("does not fetch remote replies collections synchronously", async () => {
    expect.assertions(4);
    const author = await seedRemoteAccount("author");
    const repliesIri = "https://remote.test/@author/posts/1/replies";
    const documentLoader = vi.fn(
      async (url: string): Promise<RemoteDocument> => {
        if (url === repliesIri) {
          throw new Error("replies collection was fetched synchronously");
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const first = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/@author/posts/1"),
        attribution: createPerson(author),
        content: "<p>Hello</p>",
        replies: new URL(repliesIri),
        to: PUBLIC_COLLECTION,
      }),
      "https://hollo.test",
      { account: author, documentLoader },
    );
    const second = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/@author/posts/1"),
        attribution: createPerson(author),
        content: "<p>Hello again</p>",
        replies: new URL(repliesIri),
        to: PUBLIC_COLLECTION,
      }),
      "https://hollo.test",
      { account: author, documentLoader },
    );
    const jobs = await db.query.remoteReplyScrapeJobs.findMany();

    expect(first).not.toBeNull();
    expect(second?.id).toBe(first?.id);
    expect(documentLoader).not.toHaveBeenCalledWith(repliesIri);
    expect(jobs.map((job) => job.repliesIri)).toEqual([repliesIri]);
  });

  it("does not overwrite replies counts during post updates", async () => {
    expect.assertions(2);
    const author = await seedRemoteAccount("author");
    const repliesIri = "https://remote.test/@author/posts/1/replies";

    const first = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/@author/posts/1"),
        attribution: createPerson(author),
        content: "<p>Hello</p>",
        replies: new URL(repliesIri),
        to: PUBLIC_COLLECTION,
      }),
      "https://hollo.test",
      { account: author },
    );
    if (first == null) throw new Error("Failed to persist post");

    await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/@author/posts/1"),
        attribution: new URL(author.iri),
        content: "<p>Hello again</p>",
        replies: new URL(repliesIri),
        to: PUBLIC_COLLECTION,
      }),
      "https://hollo.test",
      {
        documentLoader: async (url): Promise<RemoteDocument> => {
          if (url !== author.iri) throw new Error(`Unexpected fetch: ${url}`);
          await db
            .update(posts)
            .set({ repliesCount: 3 })
            .where(eq(posts.id, first.id));
          return {
            contextUrl: null,
            document: {
              "@context": "https://www.w3.org/ns/activitystreams",
              id: author.iri,
              type: "Person",
              name: author.handle,
              inbox: `${author.iri}/inbox`,
              followers: author.followersUrl,
            },
            documentUrl: url,
          };
        },
      },
    );

    const post = await db.query.posts.findFirst({
      where: eq(posts.id, first.id),
    });
    const jobs = await db.query.remoteReplyScrapeJobs.findMany();
    expect(post?.repliesCount).toBe(3);
    expect(jobs.map((job) => job.repliesIri)).toEqual([repliesIri]);
  });
});
