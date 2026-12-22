import {
  createFederation,
  generateCryptoKeyPair,
  type InboxContext,
  MemoryKvStore,
  signRequest,
} from "@fedify/fedify";
import {
  Announce,
  Create,
  CryptographicKey,
  Image,
  Mention,
  Note,
  Person,
  PUBLIC_COLLECTION,
  type RemoteDocument,
  Tombstone,
  Update,
} from "@fedify/vocab";
import {
  FetchError,
  LanguageString,
  preloadedContexts,
} from "@fedify/vocab-runtime";
import { getLogger } from "@logtape/logtape";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase } from "../../tests/helpers";
import { createAccount } from "../../tests/helpers/oauth";
import db from "../db";
import {
  accounts,
  follows,
  instances,
  notifications,
  pollOptions,
  polls,
  pollVotes,
  posts,
  timelinePosts,
  listMembers,
  listPosts,
  lists,
  mutes,
} from "../schema";
import type { Uuid } from "../uuid";
import * as attachmentDownload from "./attachment";
import { onCreated, onPostShared, onPostUpdated } from "./inbox";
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

  it("keeps a post and its other media when an attachment download is denied", async () => {
    const author = await seedRemoteAccount("author");
    const deniedUrl = new URL("https://remote.test/media/denied");
    const acceptedUrl = new URL("https://remote.test/media/accepted");
    const download = vi
      .spyOn(attachmentDownload, "fetchRemoteAttachment")
      .mockRejectedValueOnce(new Error("Transport denied"))
      .mockResolvedValueOnce({
        mediaType: "image/png",
        bytes: Uint8Array.of(0).buffer,
      })
      .mockRejectedValue(new Error("Unexpected attachment download"));
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected global fetch"));
    const log = vi.spyOn(getLogger(["hollo", "federation", "post"]), "debug");
    try {
      const post = await persistPost(
        db,
        new Note({
          id: new URL("https://remote.test/notes/media"),
          attribution: createPerson(author),
          to: PUBLIC_COLLECTION,
          attachments: [
            new Image({ url: deniedUrl, mediaType: "image/png" }),
            new Image({
              url: acceptedUrl,
              mediaType: "image/png",
              width: 640,
              height: 480,
            }),
          ],
        }),
        "https://hollo.test",
        { account: author },
      );

      expect(post).toMatchObject({
        iri: "https://remote.test/notes/media",
        media: [
          {
            url: acceptedUrl.href,
            type: "image/png",
            thumbnailUrl: acceptedUrl.href,
            width: 640,
            height: 480,
          },
        ],
      });
      expect(download.mock.calls).toEqual([
        [deniedUrl.href, "image/png"],
        [acceptedUrl.href, "image/png"],
      ]);
      expect(fetch).not.toHaveBeenCalled();
      const skipCalls = log.mock.calls.filter(
        (call: readonly unknown[]) =>
          call[0] === "Skipped media download for post {postId}",
      );
      expect(skipCalls).toEqual([
        ["Skipped media download for post {postId}", { postId: post!.id }],
      ]);
    } finally {
      log.mockRestore();
      fetch.mockRestore();
      download.mockRestore();
    }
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
    const persistWithUnavailableAttachment = (object: Note) =>
      persistPost(
        db,
        object.clone({
          attachments: [new URL("https://remote.test/attachments/unavailable")],
        }),
        "https://hollo.test",
        {
          account: author,
          documentLoader: async () => {
            throw new Error("Attachment is unavailable");
          },
        },
      );
    await expect(persistWithUnavailableAttachment(reply)).rejects.toThrow(
      "Attachment is unavailable",
    );
    expect(
      await db.query.posts.findFirst({ where: eq(posts.id, post!.id) }),
    ).toMatchObject({ replyTargetId: parentId });

    expect(await db.query.timelinePosts.findFirst({ where })).toBeUndefined();
    expect(
      await db.query.listPosts.findFirst({ where: listWhere }),
    ).toBeUndefined();

    await persist(note);
    const mutedAuthorId = crypto.randomUUID() as Uuid;
    await db.insert(mutes).values({
      id: mutedAuthorId,
      accountId: owner.id,
      mutedAccountId: author.id,
    });
    await persist(reply);
    await expect(persistWithUnavailableAttachment(note)).rejects.toThrow(
      "Attachment is unavailable",
    );
    expect(
      await db.query.posts.findFirst({ where: eq(posts.id, post!.id) }),
    ).toMatchObject({ replyTargetId: null, inReplyToIri: null });
    await persist(note);
    expect(await db.query.timelinePosts.findFirst({ where })).toBeDefined();
    expect(
      await db.query.listPosts.findFirst({ where: listWhere }),
    ).toBeDefined();
    await persist(reply);
    await db.delete(mutes).where(eq(mutes.id, mutedAuthorId));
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
    const eligibleParentIri = new URL(
      "https://remote.test/notes/eligible-parent",
    );
    await db.insert(posts).values({
      id: crypto.randomUUID() as Uuid,
      iri: eligibleParentIri.href,
      accountId: parentAuthor.id,
      type: "Note",
      visibility: "public",
    });
    const eligibleReply = note.clone({ replyTarget: eligibleParentIri });
    await db.insert(mutes).values({
      id: mutedAuthorId,
      accountId: owner.id,
      mutedAccountId: author.id,
    });
    await persist(
      eligibleReply.clone({ to: new URL("https://remote.test/@someone-else") }),
    );
    expect(await db.query.timelinePosts.findFirst({ where })).toBeUndefined();
    expect(
      await db.query.listPosts.findFirst({ where: listWhere }),
    ).toBeUndefined();
    await persist(eligibleReply);
    await db.delete(mutes).where(eq(mutes.id, mutedAuthorId));
    expect(await db.query.timelinePosts.findFirst({ where })).toBeDefined();
    expect(
      await db.query.listPosts.findFirst({ where: listWhere }),
    ).toBeDefined();
    await persist(note.clone({ replyTarget: parent }));
    expect(await db.query.timelinePosts.findFirst({ where })).toBeUndefined();
    expect(
      await db.query.listPosts.findFirst({ where: listWhere }),
    ).toBeUndefined();
    const selfParentIri = new URL("https://remote.test/notes/self-thread");
    await db.insert(posts).values({
      id: crypto.randomUUID() as Uuid,
      iri: selfParentIri.href,
      accountId: author.id,
      type: "Note",
      visibility: "public",
    });
    await db.insert(mutes).values({
      id: mutedAuthorId,
      accountId: owner.id,
      mutedAccountId: author.id,
    });
    await persist(note.clone({ replyTarget: selfParentIri }));
    await db.delete(mutes).where(eq(mutes.id, mutedAuthorId));
    expect(await db.query.timelinePosts.findFirst({ where })).toBeDefined();
    expect(
      await db.query.listPosts.findFirst({ where: listWhere }),
    ).toBeDefined();

    for (const account of [parentAuthor, author]) {
      const muteId = crypto.randomUUID() as Uuid;
      await db.insert(mutes).values({
        id: muteId,
        accountId: owner.id,
        mutedAccountId: account.id,
      });
      await persist(eligibleReply);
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

describe("incoming replies and votes", () => {
  beforeEach(cleanDatabase);

  async function createReply(
    options: {
      status?: number;
      visibility?: "public" | "unlisted" | "private";
    } = {},
  ) {
    const recipient = await createAccount();
    const recipientIri = new URL("https://hollo.test/@hollo");
    const author = await seedRemoteAccount("reply-author");
    const parent = new URL("https://third.test/notes/private");
    const note = new Note({
      id: new URL("https://remote.test/notes/reply"),
      attribution: createPerson(author),
      name: "Named reply",
      content: "Reply body",
      replyTarget: parent,
      to:
        options.visibility === "public"
          ? PUBLIC_COLLECTION
          : options.visibility === "private"
            ? new URL(author.followersUrl!)
            : recipientIri,
      cc: options.visibility === "unlisted" ? PUBLIC_COLLECTION : null,
      tags: [new Mention({ name: "@hollo@hollo.test", href: recipientIri })],
    });
    const create = new Create({
      id: new URL("https://remote.test/activities/reply"),
      actor: new URL(author.iri),
      object: note,
    });
    const documentLoader = vi.fn(async (url: string) => {
      if (url !== parent.href) throw new Error(`Unexpected fetch: ${url}`);
      throw new FetchError(
        url,
        "Parent fetch failed",
        new Response(null, { status: options.status ?? 404 }),
      );
    });
    const ctx = { ...createCtx().ctx, documentLoader };
    return { ctx, create, note, parent, recipient };
  }

  it.each([401, 403, 404, 410])(
    "saves and notifies a direct reply when fetching the parent returns %i",
    async (status) => {
      const { ctx, create, note, parent, recipient } = await createReply({
        status,
      });

      await onCreated(ctx, create);
      await onCreated(ctx, create);

      const reply = await db.query.posts.findFirst({
        where: eq(posts.iri, note.id!.href),
      });
      expect(reply).toMatchObject({
        visibility: "direct",
        replyTargetId: null,
        inReplyToIri: parent.href,
      });
      expect(
        await db.query.notifications.findMany({
          where: and(
            eq(notifications.accountOwnerId, recipient.id),
            eq(notifications.type, "mention"),
          ),
        }),
      ).toEqual([expect.objectContaining({ targetPostId: reply?.id })]);
    },
  );

  it.each([
    { status: 429 },
    { status: 503 },
    { visibility: "public" },
    { visibility: "unlisted" },
    { visibility: "private" },
  ] as const)(
    "propagates parent errors outside the direct unavailable-parent policy (%j)",
    async (options) => {
      const { ctx, create, note } = await createReply(options);
      await expect(onCreated(ctx, create)).rejects.toBeInstanceOf(FetchError);
      expect(
        await db.query.posts.findFirst({ where: eq(posts.iri, note.id!.href) }),
      ).toBeUndefined();
    },
  );

  it("preserves the normal parent error when the Create actor differs", async () => {
    const { ctx, create, note } = await createReply();
    const otherActor = new URL("https://remote.test/@other-actor");
    await expect(
      onCreated(ctx, create.clone({ actor: otherActor })),
    ).rejects.toBeInstanceOf(FetchError);
    expect(
      await db.query.posts.findFirst({ where: eq(posts.iri, note.id!.href) }),
    ).toBeUndefined();
  });

  it("preserves the normal parent error when an Update has no stored post", async () => {
    const { ctx, create, note } = await createReply();
    const update = new Update({ actor: create.actorId, object: note });
    await expect(onPostUpdated(ctx, update)).rejects.toBeInstanceOf(FetchError);
    expect(
      await db.query.posts.findFirst({ where: eq(posts.iri, note.id!.href) }),
    ).toBeUndefined();
  });

  it("links a direct reply to a reachable parent whose own parent is unavailable", async () => {
    const { ctx, create, note, parent } = await createReply();
    const parentAuthor = await seedRemoteAccount("parent-author");
    const ancestor = new URL("https://third.test/notes/ancestor");
    const parentNote = new Note({
      id: parent,
      attribution: createPerson(parentAuthor),
      content: "Parent body",
      to: PUBLIC_COLLECTION,
      replyTarget: ancestor,
    });
    const documentLoader = async (url: string): Promise<RemoteDocument> => {
      if (url === parent.href)
        return {
          contextUrl: null,
          documentUrl: url,
          document: await parentNote.toJsonLd(),
        };
      if (url === parentAuthor.iri)
        return {
          contextUrl: null,
          documentUrl: url,
          document: await createPerson(parentAuthor).toJsonLd(),
        };
      if (url !== ancestor.href) throw new Error(`Unexpected fetch: ${url}`);
      throw new FetchError(
        url,
        "Ancestor fetch failed",
        new Response(null, { status: 404 }),
      );
    };
    await onCreated({ ...ctx, documentLoader }, create);
    const savedParent = await db.query.posts.findFirst({
      where: eq(posts.iri, parent.href),
    });
    expect(savedParent).toMatchObject({
      visibility: "public",
      replyTargetId: null,
      inReplyToIri: ancestor.href,
    });
    expect(
      await db.query.posts.findFirst({ where: eq(posts.iri, note.id!.href) }),
    ).toMatchObject({
      visibility: "direct",
      replyTargetId: savedParent?.id,
      inReplyToIri: parent.href,
    });
  });

  it.each(["deleted", "renamed"] as const)(
    "saves a direct reply if its cached parent is %s before the write",
    async (change) => {
      const { ctx, create, note, parent } = await createReply();
      const parentAuthor = await seedRemoteAccount("parent-author");
      const parentId = crypto.randomUUID() as Uuid;
      await db.insert(posts).values({
        id: parentId,
        iri: parent.href,
        accountId: parentAuthor.id,
        type: "Note",
        visibility: "direct",
      });
      const renamedIri = new URL("https://third.test/notes/renamed").href;
      const getTags = note.getTags.bind(note);
      vi.spyOn(note, "getTags").mockImplementation(async function* (options) {
        if (change === "deleted") {
          await db.delete(posts).where(eq(posts.id, parentId));
        } else {
          await db
            .update(posts)
            .set({ iri: renamedIri })
            .where(eq(posts.id, parentId));
        }
        yield* getTags(options);
      });
      await onCreated(ctx, create);
      expect(
        await db.query.posts.findFirst({ where: eq(posts.iri, note.id!.href) }),
      ).toMatchObject({
        replyTargetId: change === "deleted" ? null : parentId,
        inReplyToIri: change === "deleted" ? parent.href : renamedIri,
      });
    },
  );

  it("updates the parent IRI of an existing direct reply without a second mention", async () => {
    const { ctx, create, note, recipient, parent } = await createReply();
    const oldId = crypto.randomUUID() as Uuid;
    const newId = crypto.randomUUID() as Uuid;
    const newParent = new URL("https://hollo.test/new-parent");
    await db.insert(posts).values([
      {
        id: oldId,
        iri: parent.href,
        accountId: recipient.id,
        type: "Note",
        visibility: "direct",
      },
      {
        id: newId,
        iri: newParent.href,
        accountId: recipient.id,
        type: "Note",
        visibility: "direct",
      },
    ]);
    await onCreated(ctx, create);
    const parentCounts = async () =>
      Promise.all(
        [oldId, newId].map(
          async (id) =>
            (await db.query.posts.findFirst({ where: eq(posts.id, id) }))
              ?.repliesCount,
        ),
      );
    expect(await parentCounts()).toEqual([1, 0]);
    await onPostUpdated(
      ctx,
      new Update({
        actor: create.actorId,
        object: note.clone({ replyTarget: newParent }),
      }),
    );
    expect(await parentCounts()).toEqual([0, 1]);
    const target = new URL("https://third.test/notes/new-parent");
    const update = new Update({
      actor: create.actorId,
      object: note.clone({ replyTarget: target }),
    });
    const documentLoader = async (url: string): Promise<RemoteDocument> => {
      if (url !== target.href) throw new Error(`Unexpected fetch: ${url}`);
      throw new FetchError(
        url,
        "New parent fetch failed",
        new Response(null, { status: 404 }),
      );
    };
    await onPostUpdated({ ...ctx, documentLoader }, update);
    expect(await parentCounts()).toEqual([0, 0]);
    expect(
      await db.query.posts.findFirst({ where: eq(posts.iri, note.id!.href) }),
    ).toMatchObject({ replyTargetId: null, inReplyToIri: target.href });
    expect(
      await db.query.notifications.findMany({
        where: and(
          eq(notifications.accountOwnerId, recipient.id),
          eq(notifications.type, "mention"),
        ),
      }),
    ).toHaveLength(1);
  });

  it("preserves the stored parent IRI when a different actor sends an Update", async () => {
    const { ctx, create, note, parent } = await createReply();
    await onCreated(ctx, create);
    const target = new URL("https://third.test/notes/new-parent");
    const update = new Update({
      actor: new URL("https://remote.test/@other-actor"),
      object: note.clone({ replyTarget: target }),
    });
    const documentLoader = async (url: string): Promise<RemoteDocument> => {
      if (url !== target.href) throw new Error(`Unexpected fetch: ${url}`);
      throw new FetchError(
        url,
        "New parent fetch failed",
        new Response(null, { status: 404 }),
      );
    };
    await expect(
      onPostUpdated({ ...ctx, documentLoader }, update),
    ).rejects.toBeInstanceOf(FetchError);
    expect(
      await db.query.posts.findFirst({ where: eq(posts.iri, note.id!.href) }),
    ).toMatchObject({ replyTargetId: null, inReplyToIri: parent.href });
  });

  it("saves a reply delivered to a signed inbox when the parent is unavailable", async () => {
    const { create, note, parent, recipient } = await createReply();
    const authorId = create.actorId!;
    const keyId = new URL("#main-key", authorId);
    const keys = await generateCryptoKeyPair();
    const author = new Person({
      id: authorId,
      name: "Reply author",
      inbox: new URL(`${authorId.href}/inbox`),
      publicKey: new CryptographicKey({
        id: keyId,
        owner: authorId,
        publicKey: keys.publicKey,
      }),
    });
    const receiver = new URL("https://hollo.test/@hollo");
    const loadAuthor = async (url: string): Promise<RemoteDocument> => {
      if (url !== authorId.href && url !== keyId.href)
        throw new Error(`Unexpected fetch: ${url}`);
      return {
        contextUrl: null,
        documentUrl: authorId.href,
        document: await author.toJsonLd(),
      };
    };
    const parentLoader = vi.fn(async (url: string): Promise<RemoteDocument> => {
      if (url !== parent.href) return await loadAuthor(url);
      throw new FetchError(
        url,
        "Parent fetch failed",
        new Response(null, { status: 404 }),
      );
    });
    const federation = createFederation<void>({
      kv: new MemoryKvStore(),
      documentLoaderFactory: () => loadAuthor,
      contextLoaderFactory: () => async (url) => {
        const document = preloadedContexts[url];
        if (document == null) throw new Error(`Unexpected context: ${url}`);
        return { contextUrl: null, documentUrl: url, document };
      },
      authenticatedDocumentLoaderFactory: () => parentLoader,
    });
    federation
      .setActorDispatcher("/@{identifier}", () => new Person({ id: receiver }))
      .setKeyPairsDispatcher(async () => [await generateCryptoKeyPair()]);
    federation
      .setInboxListeners("/@{identifier}/inbox", "/inbox")
      .on(Create, onCreated);

    const json = await create.toJsonLd();
    const request = await signRequest(
      new Request(`${receiver.href}/inbox`, {
        method: "POST",
        headers: { "Content-Type": "application/activity+json" },
        body: JSON.stringify(json),
      }),
      keys.privateKey,
      keyId,
    );
    const response = await federation.fetch(request, {
      contextData: undefined,
    });
    expect(response.status, await response.text()).toBe(202);
    expect(parentLoader.mock.calls.map(([url]) => url)).toContain(parent.href);
    const reply = await db.query.posts.findFirst({
      where: eq(posts.iri, note.id!.href),
    });
    expect(reply).toMatchObject({
      inReplyToIri: parent.href,
      replyTargetId: null,
    });
    expect(
      await db.query.notifications.findMany({
        where: and(
          eq(notifications.accountOwnerId, recipient.id),
          eq(notifications.type, "mention"),
        ),
      }),
    ).toEqual([expect.objectContaining({ targetPostId: reply?.id })]);
  });

  it("keeps named replies separate from bodyless votes", async () => {
    const author = await seedRemoteAccount("voter");
    const pollOwner = await seedRemoteAccount("poll-owner");
    const pollId = crypto.randomUUID() as Uuid;
    const pollIri = new URL("https://remote.test/notes/question");
    await db.insert(polls).values({
      id: pollId,
      multiple: false,
      expires: new Date(Date.now() + 60_000),
    });
    await db.insert(pollOptions).values([
      { pollId, index: 3, title: "Choice" },
      { pollId, index: 7, title: "Other choice" },
    ]);
    await db.insert(posts).values({
      id: crypto.randomUUID() as Uuid,
      iri: pollIri.href,
      type: "Question",
      accountId: pollOwner.id,
      pollId,
      visibility: "public",
    });
    const { ctx } = createCtx();
    const create = (
      suffix: string,
      name: string,
      body?: string | Note["contents"],
    ) =>
      new Create({
        id: new URL(`https://remote.test/activities/${suffix}`),
        actor: new URL(author.iri),
        object: new Note({
          id: new URL(`https://remote.test/notes/${suffix}`),
          attribution: createPerson(author),
          name,
          contents: typeof body === "string" ? [body] : body,
          replyTarget: pollIri,
          to: new URL(pollOwner.iri),
        }),
      });

    const votes = () =>
      db.query.pollVotes.findMany({ where: eq(pollVotes.pollId, pollId) });
    await onCreated(ctx, create("vote", "Choice"));
    expect(await votes()).toMatchObject([
      { accountId: author.id, optionIndex: 3 },
    ]);
    await onCreated(ctx, create("whitespace-vote", "Other choice", " \t "));
    expect(await votes()).toMatchObject([
      { accountId: author.id, optionIndex: 7 },
    ]);
    await onCreated(ctx, create("bad-vote", "Unknown option"));
    await onCreated(
      ctx,
      create("reply-to-poll", "Choice", "I have a question"),
    );
    await onCreated(ctx, create("markup-reply", "Choice", "<p></p>"));
    await onCreated(
      ctx,
      create("translated-reply", "Choice", [
        " ",
        new LanguageString("A translated reply", "ko"),
      ]),
    );

    expect(await votes()).toMatchObject([
      { accountId: author.id, optionIndex: 7 },
    ]);
    expect(
      await db.query.posts.findFirst({
        where: eq(posts.iri, "https://remote.test/notes/reply-to-poll"),
      }),
    ).toMatchObject({
      contentHtml: "I have a question",
      inReplyToIri: pollIri.href,
    });
    expect(
      await db.query.posts.findFirst({
        where: eq(posts.iri, "https://remote.test/notes/bad-vote"),
      }),
    ).toBeUndefined();
    expect(
      await db.query.posts.findFirst({
        where: eq(posts.iri, "https://remote.test/notes/whitespace-vote"),
      }),
    ).toBeUndefined();
    expect(
      await db.query.posts.findFirst({
        where: eq(posts.iri, "https://remote.test/notes/markup-reply"),
      }),
    ).toMatchObject({ inReplyToIri: pollIri.href });
    expect(
      await db.query.posts.findFirst({
        where: eq(posts.iri, "https://remote.test/notes/translated-reply"),
      }),
    ).toMatchObject({
      contentHtml: "A translated reply",
      language: "ko",
      inReplyToIri: pollIri.href,
    });
  });
});
