import {
  type Context,
  createFederation,
  generateCryptoKeyPair,
  type InboxContext,
  MemoryKvStore,
  signRequest,
} from "@fedify/fedify";
import {
  Announce,
  Article,
  Collection,
  type DocumentLoader,
  Emoji,
  EmojiReact,
  Create,
  CryptographicKey,
  Image,
  InteractionPolicy,
  InteractionRule,
  LanguageString,
  Link,
  Mention,
  Note,
  OrderedCollection,
  OrderedCollectionPage,
  Person,
  PUBLIC_COLLECTION,
  Question,
  QuoteAuthorization,
  type RemoteDocument,
  Tombstone,
  Update,
} from "@fedify/vocab";
import { FetchError, preloadedContexts } from "@fedify/vocab-runtime";
import { getLogger } from "@logtape/logtape";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase } from "../../tests/helpers";
import { createAccount } from "../../tests/helpers/oauth";
import db from "../db";
import {
  accounts,
  blocks,
  follows,
  instances,
  listMembers,
  lists,
  mutes,
  pollOptions,
  polls,
  pollVotes,
  posts,
} from "../schema";
import type { Uuid } from "../uuid";
import * as attachmentDownload from "./attachment";
import { toTemporalInstant } from "./date";
import { onCreated, onPostShared, onPostUpdated } from "./inbox";
import federation from "./index";
import { persistPost, persistSharingPost, toObject } from "./post";
import { getQuoteAuthorizationIri } from "./quote";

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
    where: { id: { eq: id } },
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

function createRemotePostObject(
  type: "Note" | "Question" | "Article",
  values: ConstructorParameters<typeof Note>[0],
) {
  if (type === "Question") return new Question(values);
  if (type === "Article") return new Article(values);
  return new Note(values);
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
    where: { id: { eq: id } },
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
      where: {
        RAW: (posts, { and, eq }) =>
          and(
            eq(posts.accountId, sharer.id),
            eq(posts.sharingId, originalPostId),
          )!,
      },
    });
    const timelineRows = await db.query.timelinePosts.findMany({
      where: { postId: { eq: first!.id } },
    });
    const originalPost = await db.query.posts.findFirst({
      where: { id: { eq: originalPostId } },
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
      where: {
        RAW: (posts, { and, eq }) =>
          and(
            eq(posts.accountId, sharer.id),
            eq(posts.sharingId, originalPostId),
          )!,
      },
    });
    const timelineRows = await db.query.timelinePosts.findMany({
      where: { postId: { eq: first!.id } },
    });
    const originalPost = await db.query.posts.findFirst({
      where: { id: { eq: originalPostId } },
    });
    expect(first).not.toBeNull();
    expect(second?.id).toBe(first?.id);
    expect(sharingPosts).toHaveLength(1);
    expect(timelineRows).toHaveLength(1);
    expect(originalPost?.sharesCount).toBe(1);
  });

  it("does not copy a poll to the sharing post", async () => {
    expect.assertions(2);
    const { actor, object, originalPostId, originalPostIri, sharer } =
      await seedShareScenario();
    const pollId = crypto.randomUUID() as Uuid;
    await db.insert(polls).values({
      id: pollId,
      multiple: false,
      expires: new Date("2026-09-01T00:00:00.000Z"),
    });
    await db.update(posts).set({ pollId }).where(eq(posts.id, originalPostId));

    const share = await persistSharingPost(
      db,
      createAnnounce(
        "https://remote.test/@sharer/announces/poll",
        actor,
        originalPostIri,
      ),
      object,
      "https://hollo.test",
      { account: sharer },
    );

    expect(share).not.toBeNull();
    expect(share?.pollId).toBeNull();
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
      where: { iri: { eq: forgedIri } },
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
      where: { id: { eq: originalPostId } },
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

  it("preserves remote media attachment order when storing and federating", async () => {
    const author = await seedRemoteAccount("media-author");
    const firstUrl = "https://remote.test/media/first.png";
    const secondUrl = "https://remote.test/media/second.png";
    const fetchSpy = vi
      .spyOn(attachmentDownload, "fetchRemoteAttachment")
      .mockResolvedValue({
        mediaType: "image/png",
        bytes: new ArrayBuffer(0),
      });
    const result = await (async () => {
      try {
        return await persistPost(
          db,
          new Note({
            id: new URL("https://remote.test/@media-author/posts/1"),
            attribution: createPerson(author),
            content: "<p>Two images</p>",
            attachments: [
              new Image({
                mediaType: "image/png",
                url: new URL(firstUrl),
                width: 100,
                height: 100,
              }),
              new Image({
                mediaType: "image/png",
                url: new URL(secondUrl),
                width: 100,
                height: 100,
              }),
            ],
            to: PUBLIC_COLLECTION,
          }),
          "https://hollo.test",
          { account: author },
        );
      } finally {
        fetchSpy.mockRestore();
      }
    })();
    if (result == null) throw new Error("Failed to persist post");

    const storedMedia = await db.query.media.findMany({
      where: { postId: { eq: result.id } },
      orderBy: { position: "asc" },
    });
    expect(storedMedia.map((medium) => medium.url)).toEqual([
      firstUrl,
      secondUrl,
    ]);
    expect(storedMedia.map((medium) => medium.position)).toEqual([0, 1]);

    const post = await db.query.posts.findFirst({
      where: { id: { eq: result.id } },
      with: {
        account: { with: { owner: true } },
        replyTarget: true,
        quoteTarget: true,
        media: true,
        poll: { with: { options: true } },
        mentions: { with: { account: true } },
      },
    });
    if (post == null) throw new Error("Failed to load post");
    const object = toObject(
      { ...post, media: post.media.toReversed() },
      {} as Context<unknown>,
    );
    const attachments = await Array.fromAsync(object.getAttachments());
    expect(
      attachments.map((attachment) =>
        attachment instanceof Image
          ? attachment.url instanceof Link
            ? attachment.url.href?.href
            : attachment.url?.href
          : null,
      ),
    ).toEqual([firstUrl, secondUrl]);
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
        [deniedUrl.href, "image/png", true],
        [acceptedUrl.href, "image/png", true],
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
    const where = { postId: { eq: post!.id }, accountId: { eq: owner.id } };
    const listWhere = { listId: { eq: listId }, postId: { eq: post!.id } };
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
      await db.query.posts.findFirst({ where: { id: { eq: post!.id } } }),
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
      await db.query.posts.findFirst({ where: { id: { eq: post!.id } } }),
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
      where: { id: { eq: first.id } },
    });
    const jobs = await db.query.remoteReplyScrapeJobs.findMany();
    expect(post?.repliesCount).toBe(3);
    expect(jobs.map((job) => job.repliesIri)).toEqual([repliesIri]);
  });

  it.each(["Note", "Question", "Article"] as const)(
    "persists remote emojiReactions for %s objects",
    async (type) => {
      expect.assertions(3);
      const author = await seedRemoteAccount("author");
      const reactor = await seedRemoteAccount(`reactor-${type}`);
      const postIri = `https://remote.test/@author/posts/reactable-${type}`;

      const result = await persistPost(
        db,
        createRemotePostObject(type, {
          id: new URL(postIri),
          attribution: createPerson(author),
          content: "<p>Hello</p>",
          emojiReactions: new Collection({
            items: [
              new EmojiReact({
                actor: createPerson(reactor),
                object: new URL(postIri),
                content: "👍",
              }),
            ],
          }),
          to: PUBLIC_COLLECTION,
        }),
        "https://hollo.test",
        { account: author },
      );

      if (result == null) throw new Error("Failed to persist post");
      const rows = await db.query.reactions.findMany({
        where: { postId: { eq: result.id } },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.accountId).toBe(reactor.id);
      expect(rows[0]?.emoji).toBe("👍");
    },
  );

  it("persists custom remote emojiReactions idempotently", async () => {
    expect.assertions(5);
    const author = await seedRemoteAccount("author");
    const unicodeReactor = await seedRemoteAccount("unicode-reactor");
    const customReactor = await seedRemoteAccount("custom-reactor");
    const postIri = "https://remote.test/@author/posts/custom-reactions";
    const note = new Note({
      id: new URL(postIri),
      attribution: createPerson(author),
      content: "<p>Hello</p>",
      emojiReactions: new Collection({
        items: [
          new EmojiReact({
            actor: createPerson(unicodeReactor),
            object: new URL(postIri),
            content: "🔥",
          }),
          new EmojiReact({
            actor: createPerson(customReactor),
            object: new URL(postIri),
            content: ":blob:",
            tags: [
              new Emoji({
                id: new URL("https://remote.test/emojis/blob"),
                name: ":blob:",
                icon: new Image({
                  url: new URL("https://remote.test/emoji/blob.png"),
                }),
              }),
            ],
          }),
        ],
      }),
      to: PUBLIC_COLLECTION,
    });

    const first = await persistPost(db, note, "https://hollo.test", {
      account: author,
    });
    const second = await persistPost(db, note, "https://hollo.test", {
      account: author,
    });
    if (first == null || second == null) {
      throw new Error("Failed to persist post");
    }

    const rows = await db.query.reactions.findMany({
      where: { postId: { eq: first.id } },
    });
    const customReaction = rows.find((row) => row.emoji === ":blob:");
    expect(second.id).toBe(first.id);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.emoji).toSorted()).toEqual([":blob:", "🔥"]);
    expect(customReaction?.emojiIri).toBe("https://remote.test/emojis/blob");
    expect(customReaction?.customEmoji).toBe(
      "https://remote.test/emoji/blob.png",
    );
  });

  it("keeps remote emojiReactions import best-effort for broken custom emoji icons", async () => {
    expect.assertions(4);
    const author = await seedRemoteAccount("author");
    const reactor = await seedRemoteAccount("broken-custom-reactor");
    const postIri = "https://remote.test/@author/posts/broken-custom-reaction";
    const iconIri = "https://remote.test/emoji/missing.png";
    const documentLoader = vi.fn(
      async (url: string): Promise<RemoteDocument> => {
        if (url === iconIri) throw new Error("Broken emoji icon");
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const result = await persistPost(
      db,
      new Note({
        id: new URL(postIri),
        attribution: createPerson(author),
        content: "<p>Hello</p>",
        emojiReactions: new Collection({
          items: [
            new EmojiReact({
              actor: createPerson(reactor),
              object: new URL(postIri),
              content: ":missing:",
              tags: [
                new Emoji({
                  id: new URL("https://remote.test/emojis/missing"),
                  name: ":missing:",
                  icon: new URL(iconIri),
                }),
              ],
            }),
          ],
        }),
        to: PUBLIC_COLLECTION,
      }),
      "https://hollo.test",
      { account: author, documentLoader },
    );
    if (result == null) throw new Error("Failed to persist post");

    const rows = await db.query.reactions.findMany({
      where: { postId: { eq: result.id } },
    });
    expect(documentLoader).toHaveBeenCalledWith(iconIri, {
      suppressError: true,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.emoji).toBe(":missing:");
    expect(rows[0]?.customEmoji).toBeNull();
  });

  it("fetches paged remote emojiReactions collections", async () => {
    expect.assertions(3);
    const author = await seedRemoteAccount("author");
    const alice = await seedRemoteAccount("alice");
    const bob = await seedRemoteAccount("bob");
    const postIri = "https://remote.test/@author/posts/paged-reactions";
    const collectionIri = `${postIri}/reactions`;
    const firstPageIri = `${collectionIri}?cursor=0`;
    const secondPageIri = `${collectionIri}?cursor=1`;
    const documentLoader = vi.fn(
      async (url: string): Promise<RemoteDocument> => {
        if (url === firstPageIri) {
          return {
            contextUrl: null,
            document: await new OrderedCollectionPage({
              id: new URL(firstPageIri),
              items: [
                new EmojiReact({
                  actor: createPerson(alice),
                  object: new URL(postIri),
                  content: "🍕",
                }),
              ],
              next: new URL(secondPageIri),
            }).toJsonLd(),
            documentUrl: url,
          };
        }
        if (url === secondPageIri) {
          return {
            contextUrl: null,
            document: await new OrderedCollectionPage({
              id: new URL(secondPageIri),
              items: [
                new EmojiReact({
                  actor: createPerson(bob),
                  object: new URL(postIri),
                  content: "🍜",
                }),
              ],
            }).toJsonLd(),
            documentUrl: url,
          };
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const result = await persistPost(
      db,
      new Note({
        id: new URL(postIri),
        attribution: createPerson(author),
        content: "<p>Hello</p>",
        emojiReactions: new OrderedCollection({
          id: new URL(collectionIri),
          first: new URL(firstPageIri),
        }),
        to: PUBLIC_COLLECTION,
      }),
      "https://hollo.test",
      { account: author, documentLoader },
    );
    if (result == null) throw new Error("Failed to persist post");

    const rows = await db.query.reactions.findMany({
      where: { postId: { eq: result.id } },
      orderBy: (reactions, { asc }) => [asc(reactions.emoji)],
    });
    expect(documentLoader).toHaveBeenCalledWith(firstPageIri, {
      suppressError: true,
    });
    expect(documentLoader).toHaveBeenCalledWith(secondPageIri, {
      suppressError: true,
    });
    expect(rows.map((row) => row.emoji)).toEqual(["🍕", "🍜"]);
  });

  it("ignores invalid remote emojiReactions items", async () => {
    expect.assertions(1);
    const author = await seedRemoteAccount("author");
    const reactor = await seedRemoteAccount("reactor");
    const postIri = "https://remote.test/@author/posts/invalid-reactions";

    const result = await persistPost(
      db,
      new Note({
        id: new URL(postIri),
        attribution: createPerson(author),
        content: "<p>Hello</p>",
        emojiReactions: new Collection({
          items: [
            new EmojiReact({
              actor: createPerson(reactor),
              object: new URL("https://remote.test/@author/posts/other"),
              content: "👍",
            }),
            new EmojiReact({
              actor: createPerson(reactor),
              object: new URL(postIri),
              content: " ",
            }),
            new Note({
              id: new URL("https://remote.test/@author/posts/not-a-reaction"),
              attribution: createPerson(author),
              content: "<p>not a reaction</p>",
            }),
          ],
        }),
        to: PUBLIC_COLLECTION,
      }),
      "https://hollo.test",
      { account: author },
    );
    if (result == null) throw new Error("Failed to persist post");

    const rows = await db.query.reactions.findMany({
      where: { postId: { eq: result.id } },
    });
    expect(rows).toHaveLength(0);
  });

  it("does not fetch remote emojiReactions when disabled", async () => {
    expect.assertions(3);
    const author = await seedRemoteAccount("author");
    const postIri = "https://remote.test/@author/posts/no-reactions-fetch";
    const collectionIri = `${postIri}/reactions`;
    const documentLoader = vi.fn(
      async (url: string): Promise<RemoteDocument> => {
        if (url === collectionIri) {
          throw new Error("emojiReactions collection was fetched");
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    );

    const result = await persistPost(
      db,
      new Note({
        id: new URL(postIri),
        attribution: createPerson(author),
        content: "<p>Hello</p>",
        emojiReactions: new URL(collectionIri),
        to: PUBLIC_COLLECTION,
      }),
      "https://hollo.test",
      { account: author, documentLoader, fetchEmojiReactions: false },
    );
    if (result == null) throw new Error("Failed to persist post");

    const rows = await db.query.reactions.findMany({
      where: { postId: { eq: result.id } },
    });
    expect(result).not.toBeNull();
    expect(documentLoader).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it("ignores posts with a published date more than 12 hours in the future", async () => {
    expect.assertions(3);
    const author = await seedRemoteAccount("author");
    const futureDate = new Date(Date.now() + 13 * 60 * 60 * 1000);
    const iri = "https://remote.test/@author/posts/future";

    const result = await persistPost(
      db,
      new Note({
        id: new URL(iri),
        attribution: createPerson(author),
        content: "<p>From the future</p>",
        to: PUBLIC_COLLECTION,
        published: toTemporalInstant(futureDate),
      }),
      "https://hollo.test",
      { account: author },
    );
    const row = await db.query.posts.findFirst({
      where: { iri: { eq: iri } },
    });
    const timelineRows = await db.query.timelinePosts.findMany();

    expect(result).toBeNull();
    expect(row).toBeUndefined();
    expect(timelineRows).toHaveLength(0);
  });

  it("ignores posts with an updated date more than 12 hours in the future", async () => {
    expect.assertions(3);
    const author = await seedRemoteAccount("author");
    const futureDate = new Date(Date.now() + 13 * 60 * 60 * 1000);
    const iri = "https://remote.test/@author/posts/future-updated";

    const result = await persistPost(
      db,
      new Note({
        id: new URL(iri),
        attribution: createPerson(author),
        content: "<p>Updated in the future</p>",
        to: PUBLIC_COLLECTION,
        updated: toTemporalInstant(futureDate),
      }),
      "https://hollo.test",
      { account: author },
    );
    const row = await db.query.posts.findFirst({
      where: { iri: { eq: iri } },
    });
    const timelineRows = await db.query.timelinePosts.findMany();

    expect(result).toBeNull();
    expect(row).toBeUndefined();
    expect(timelineRows).toHaveLength(0);
  });

  it("accepts posts with a published date slightly in the future (within 12 hours)", async () => {
    expect.assertions(1);
    const author = await seedRemoteAccount("author");
    const slightlyFutureDate = new Date(Date.now() + 11 * 60 * 60 * 1000);

    const result = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/@author/posts/near-future"),
        attribution: createPerson(author),
        content: "<p>Slightly future</p>",
        to: PUBLIC_COLLECTION,
        published: toTemporalInstant(slightlyFutureDate),
      }),
      "https://hollo.test",
      { account: author },
    );

    expect(result).not.toBeNull();
  });

  it("accepts posts with a pre-epoch timestamp without crashing", async () => {
    expect.assertions(2);
    const author = await seedRemoteAccount("author");
    // 1963-11-22, before Unix epoch (1970-01-01)
    const preEpochDate = new Date("1963-11-22T12:30:00Z");

    const result = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/@author/posts/old-post"),
        attribution: createPerson(author),
        content: "<p>A very old post</p>",
        to: PUBLIC_COLLECTION,
        published: toTemporalInstant(preEpochDate),
      }),
      "https://hollo.test",
      { account: author },
    );

    expect(result).not.toBeNull();
    expect(result?.published).toEqual(preEpochDate);
  });

  it("does not treat remote mention profile links as preview-card links", async () => {
    expect.assertions(3);
    const author = await seedRemoteAccount("author");
    const mentioned = await seedRemoteAccount("mentioned");
    const mentionedProfileUrl = "https://remote.test/users/mentioned";
    await db
      .update(accounts)
      .set({ url: mentionedProfileUrl })
      .where(eq(accounts.id, mentioned.id));

    const result = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/@author/posts/mention-only"),
        attribution: createPerson(author),
        content:
          `<p><a href="${mentionedProfileUrl}">` +
          "@<bdi>mentioned@remote.test</bdi></a> hello</p>",
        tags: [
          new Mention({
            href: new URL(mentioned.iri),
            name: mentioned.handle,
          }),
        ],
        to: PUBLIC_COLLECTION,
      }),
      "https://hollo.test",
      { account: author },
    );
    if (result == null) throw new Error("Failed to persist post");

    const post = await db.query.posts.findFirst({
      where: { id: { eq: result.id } },
    });
    const mentionRows = await db.query.mentions.findMany({
      where: { postId: { eq: result.id } },
    });

    expect(result).not.toBeNull();
    expect(post?.previewCard).toBeNull();
    expect(mentionRows).toEqual([
      { accountId: mentioned.id, postId: result.id },
    ]);
  });

  it.each(["id", "url", "link"] as const)(
    "does not fetch footnote navigation as a preview through the object %s",
    async (kind) => {
      const author = await seedRemoteAccount("author");
      const id = new URL(`https://remote.test/@author/posts/footnote-${kind}`);
      const display = new URL(`https://remote.test/display/footnote-${kind}`);
      const target = kind === "id" ? id : display;
      const preview = vi
        .spyOn(await import("../previewcard"), "fetchPreviewCard")
        .mockResolvedValue(null);
      try {
        const result = await persistPost(
          db,
          new Note({
            id,
            url:
              kind === "id"
                ? null
                : kind === "url"
                  ? display
                  : new Link({ href: display }),
            attribution: createPerson(author),
            content: `<p>Text<a href="${target.href}#fn-hollo-post-1">[1]</a></p>`,
            to: PUBLIC_COLLECTION,
          }),
          "https://hollo.test",
          { account: author },
        );
        expect(result).not.toBeNull();
        expect(result?.previewCard).toBeNull();
        expect(preview).not.toHaveBeenCalled();
      } finally {
        preview.mockRestore();
      }
    },
  );

  it("stores the language when content is accompanied by contentMap", async () => {
    expect.assertions(2);
    const author = await seedRemoteAccount("author");
    const object = await Note.fromJsonLd({
      "@context": "https://www.w3.org/ns/activitystreams",
      type: "Note",
      id: "https://remote.test/@author/posts/content-map",
      content: "<p>こんにちは</p>",
      contentMap: { ja: "<p>こんにちは</p>" },
      to: PUBLIC_COLLECTION.href,
    });

    const result = await persistPost(
      db,
      object.clone({ attribution: createPerson(author) }),
      "https://hollo.test",
      { account: author },
    );

    expect(result?.contentHtml).toBe("<p>こんにちは</p>");
    expect(result?.language).toBe("ja");
  });

  it("stores the language from summaryMap when content has none", async () => {
    expect.assertions(1);
    const author = await seedRemoteAccount("author");
    const object = await Note.fromJsonLd({
      "@context": "https://www.w3.org/ns/activitystreams",
      type: "Note",
      id: "https://remote.test/@author/posts/summary-map",
      summary: "CW",
      summaryMap: { "zh-TW": "CW" },
      content: "<p>內容</p>",
      to: PUBLIC_COLLECTION.href,
    });

    const result = await persistPost(
      db,
      object.clone({ attribution: createPerson(author) }),
      "https://hollo.test",
      { account: author },
    );

    expect(result?.language).toBe("zh-TW");
  });

  it("normalizes extended language tags such as zh-YUE", async () => {
    expect.assertions(1);
    const author = await seedRemoteAccount("author");
    const object = await Note.fromJsonLd({
      "@context": "https://www.w3.org/ns/activitystreams",
      type: "Note",
      id: "https://remote.test/@author/posts/extlang",
      content: "<p>你好</p>",
      contentMap: { "zh-YUE": "<p>你好</p>" },
      to: PUBLIC_COLLECTION.href,
    });

    const result = await persistPost(
      db,
      object.clone({ attribution: createPerson(author) }),
      "https://hollo.test",
      { account: author },
    );

    expect(result?.language).toBe("yue");
  });

  it("ignores undetermined languages from a default @language", async () => {
    expect.assertions(1);
    const author = await seedRemoteAccount("author");
    const object = await Note.fromJsonLd({
      "@context": [
        "https://www.w3.org/ns/activitystreams",
        { "@language": "und" },
      ],
      type: "Note",
      id: "https://remote.test/@author/posts/default-language",
      content: "<p>こんにちは</p>",
      contentMap: { ja: "<p>こんにちは</p>" },
      to: PUBLIC_COLLECTION.href,
    });

    const result = await persistPost(
      db,
      object.clone({ attribution: createPerson(author) }),
      "https://hollo.test",
      { account: author },
    );

    expect(result?.language).toBe("ja");
  });
});

describe("persistPost Article titles", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  async function persistAndLoad(object: Article | Note) {
    const author = await seedRemoteAccount("author");
    const result = await persistPost(db, object, "https://hollo.test", {
      account: author,
    });
    if (result == null) throw new Error("Failed to persist post");
    return await db.query.posts.findFirst({
      where: { id: { eq: result.id } },
    });
  }

  function createArticle(
    values: Omit<ConstructorParameters<typeof Article>[0], "id">,
  ) {
    return new Article({
      id: new URL("https://remote.test/@author/articles/1"),
      attribution: new Person({
        id: new URL("https://remote.test/@author"),
        inbox: new URL("https://remote.test/@author/inbox"),
      }),
      to: PUBLIC_COLLECTION,
      ...values,
    });
  }

  it("stores the trimmed name of an Article", async () => {
    expect.assertions(1);
    const post = await persistAndLoad(
      createArticle({
        name: "  Why I left  ",
        content: "<p>Body</p>",
      }),
    );
    expect(post?.name).toBe("Why I left");
  });

  it("stores null for a whitespace-only Article name", async () => {
    expect.assertions(1);
    const post = await persistAndLoad(
      createArticle({ name: "   ", content: "<p>Body</p>" }),
    );
    expect(post?.name).toBeNull();
  });

  it("ignores the name of a Note", async () => {
    expect.assertions(1);
    const post = await persistAndLoad(
      new Note({
        id: new URL("https://remote.test/@author/posts/named-note"),
        attribution: new Person({
          id: new URL("https://remote.test/@author"),
          inbox: new URL("https://remote.test/@author/inbox"),
        }),
        name: "Not a title",
        content: "<p>Body</p>",
        to: PUBLIC_COLLECTION,
      }),
    );
    expect(post?.name).toBeNull();
  });

  it("uses the name locale only when content and summary have none", async () => {
    expect.assertions(1);
    const post = await persistAndLoad(
      createArticle({
        name: new LanguageString("제목", "ko"),
        content: "<p>Body</p>",
      }),
    );
    expect(post?.language).toBe("ko");
  });

  it("prefers the content locale over the name locale", async () => {
    expect.assertions(1);
    const post = await persistAndLoad(
      createArticle({
        name: new LanguageString("Title", "en"),
        summary: new LanguageString("要約", "ja"),
        content: new LanguageString("<p>본문</p>", "ko"),
      }),
    );
    expect(post?.language).toBe("ko");
  });

  it("prefers the summary locale over the name locale", async () => {
    expect.assertions(1);
    const post = await persistAndLoad(
      createArticle({
        name: new LanguageString("Title", "en"),
        summary: new LanguageString("要約", "ja"),
        content: "<p>Body</p>",
      }),
    );
    expect(post?.language).toBe("ja");
  });

  it("uses the nameMap locale when name is accompanied by nameMap", async () => {
    expect.assertions(1);
    const object = await Article.fromJsonLd({
      "@context": "https://www.w3.org/ns/activitystreams",
      type: "Article",
      id: "https://remote.test/@author/articles/1",
      name: "제목",
      nameMap: { ko: "제목" },
      content: "<p>Body</p>",
      to: PUBLIC_COLLECTION.href,
    });
    const post = await persistAndLoad(
      object.clone({
        attribution: new Person({
          id: new URL("https://remote.test/@author"),
          inbox: new URL("https://remote.test/@author/inbox"),
        }),
      }),
    );
    expect(post?.language).toBe("ko");
  });
});

describe("toObject", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  async function getObjectJson(postId: Uuid) {
    return await getObjectJsonWithContext(postId);
  }

  async function getObjectJsonWithContext(
    postId: Uuid,
    ctxOverrides: Partial<Context<unknown>> = {},
  ) {
    const post = await db.query.posts.findFirst({
      where: { id: { eq: postId } },
      with: {
        account: { with: { owner: true } },
        replyTarget: true,
        quoteTarget: true,
        media: true,
        poll: { with: { options: true } },
        mentions: { with: { account: true } },
        replies: true,
      },
    });
    if (post == null) throw new Error("Failed to load post");
    const ctx = Object.assign(
      federation.createContext(new Request("https://hollo.test/"), undefined),
      ctxOverrides,
    );
    return await toObject(post, ctx).toJsonLd();
  }

  it("emits the plain name of an Article without a nameMap", async () => {
    expect.assertions(2);
    const author = await seedRemoteAccount("article-author");
    const postId = crypto.randomUUID() as Uuid;
    await db.insert(posts).values({
      id: postId,
      iri: "https://remote.test/@article-author/articles/1",
      type: "Article",
      accountId: author.id,
      visibility: "public",
      name: "English title",
      contentHtml: "<p>한국어 본문</p>",
      content: "한국어 본문",
      language: "ko",
      published: new Date(),
    });

    const json = await getObjectJson(postId);

    expect(json).toMatchObject({ type: "Article", name: "English title" });
    expect(json).not.toHaveProperty("nameMap");
  });

  it("does not emit a name for a Note", async () => {
    expect.assertions(1);
    const author = await seedRemoteAccount("note-author");
    const postId = crypto.randomUUID() as Uuid;
    await db.insert(posts).values({
      id: postId,
      iri: "https://remote.test/@note-author/posts/1",
      type: "Note",
      accountId: author.id,
      visibility: "public",
      name: "Stale title",
      contentHtml: "<p>Body</p>",
      content: "Body",
      published: new Date(),
    });

    const json = await getObjectJson(postId);

    expect(json).not.toHaveProperty("name");
  });

  it("adds a quote-inline fallback to explicit quote content", async () => {
    const account = await createAccount({ username: "quote-author" });
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotePostId = crypto.randomUUID() as Uuid;
    const quoteTargetUrl = "https://remote.test/@quoted/1";

    await db.insert(posts).values([
      {
        id: quotedPostId,
        iri: "https://remote.test/objects/1",
        type: "Note",
        accountId: account.id as Uuid,
        visibility: "public",
        contentHtml: "<p>Quoted post</p>",
        content: "Quoted post",
        url: quoteTargetUrl,
        published: new Date(),
      },
      {
        id: quotePostId,
        iri: `https://hollo.test/@quote-author/${quotePostId}`,
        type: "Note",
        accountId: account.id as Uuid,
        quoteTargetId: quotedPostId,
        visibility: "public",
        contentHtml: "<p>My take</p>\n",
        content: "My take",
        published: new Date(),
      },
    ]);

    const json = await getObjectJson(quotePostId);

    expect(json).toMatchObject({
      content:
        '<p>My take</p>\n<p class="quote-inline">RE: ' +
        `<a href="${quoteTargetUrl}">${quoteTargetUrl}</a></p>`,
    });
  });

  it("emits quote-inline fallback content for quote-only posts", async () => {
    const account = await createAccount({ username: "quote-author" });
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotePostId = crypto.randomUUID() as Uuid;
    const quoteTargetUrl = "https://remote.test/@quoted/2";

    await db.insert(posts).values([
      {
        id: quotedPostId,
        iri: "https://remote.test/objects/2",
        type: "Note",
        accountId: account.id as Uuid,
        visibility: "public",
        contentHtml: "<p>Quoted post</p>",
        content: "Quoted post",
        url: quoteTargetUrl,
        published: new Date(),
      },
      {
        id: quotePostId,
        iri: `https://hollo.test/@quote-author/${quotePostId}`,
        type: "Note",
        accountId: account.id as Uuid,
        quoteTargetId: quotedPostId,
        visibility: "public",
        contentHtml: null,
        content: null,
        published: new Date(),
      },
    ]);

    const json = await getObjectJson(quotePostId);

    expect(json).toMatchObject({
      content:
        `<p class="quote-inline">RE: ` +
        `<a href="${quoteTargetUrl}">${quoteTargetUrl}</a></p>`,
    });
  });

  it("does not duplicate quote-inline fallback when content links the quote target", async () => {
    const account = await createAccount({ username: "quote-author" });
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotePostId = crypto.randomUUID() as Uuid;
    const quoteTargetUrl = "https://remote.test/@quoted/3";
    const contentHtml = `<p>Read <a href="${quoteTargetUrl}">${quoteTargetUrl}</a></p>`;

    await db.insert(posts).values([
      {
        id: quotedPostId,
        iri: "https://remote.test/objects/3",
        type: "Note",
        accountId: account.id as Uuid,
        visibility: "public",
        contentHtml: "<p>Quoted post</p>",
        content: "Quoted post",
        url: quoteTargetUrl,
        published: new Date(),
      },
      {
        id: quotePostId,
        iri: `https://hollo.test/@quote-author/${quotePostId}`,
        type: "Note",
        accountId: account.id as Uuid,
        quoteTargetId: quotedPostId,
        visibility: "public",
        contentHtml,
        content: "Read the quoted post",
        published: new Date(),
      },
    ]);

    const json = await getObjectJson(quotePostId);

    expect(json).toMatchObject({ content: contentHtml });
  });

  it("adds a quote-inline fallback when quote-inline appears only as body text", async () => {
    const account = await createAccount({ username: "quote-author" });
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotePostId = crypto.randomUUID() as Uuid;
    const quoteTargetUrl = "https://remote.test/@quoted/4";
    const contentHtml = "<p>The phrase quote-inline is just text.</p>";

    await db.insert(posts).values([
      {
        id: quotedPostId,
        iri: "https://remote.test/objects/4",
        type: "Note",
        accountId: account.id as Uuid,
        visibility: "public",
        contentHtml: "<p>Quoted post</p>",
        content: "Quoted post",
        url: quoteTargetUrl,
        published: new Date(),
      },
      {
        id: quotePostId,
        iri: `https://hollo.test/@quote-author/${quotePostId}`,
        type: "Note",
        accountId: account.id as Uuid,
        quoteTargetId: quotedPostId,
        visibility: "public",
        contentHtml,
        content: "The phrase quote-inline is just text.",
        published: new Date(),
      },
    ]);

    const json = await getObjectJson(quotePostId);

    expect(json).toMatchObject({
      content:
        `${contentHtml}<p class="quote-inline">RE: ` +
        `<a href="${quoteTargetUrl}">${quoteTargetUrl}</a></p>`,
    });
  });

  it("does not duplicate quote-inline fallback for an escaped query string target link", async () => {
    const account = await createAccount({ username: "quote-author" });
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotePostId = crypto.randomUUID() as Uuid;
    const quoteTargetUrl = "https://remote.test/@quoted/5?first=1&second=2";
    const contentHtml =
      '<p>Read <a href="https://remote.test/@quoted/5?first=1&#38;second=2">' +
      "the quoted post</a></p>";

    await db.insert(posts).values([
      {
        id: quotedPostId,
        iri: "https://remote.test/objects/5",
        type: "Note",
        accountId: account.id as Uuid,
        visibility: "public",
        contentHtml: "<p>Quoted post</p>",
        content: "Quoted post",
        url: quoteTargetUrl,
        published: new Date(),
      },
      {
        id: quotePostId,
        iri: `https://hollo.test/@quote-author/${quotePostId}`,
        type: "Note",
        accountId: account.id as Uuid,
        quoteTargetId: quotedPostId,
        visibility: "public",
        contentHtml,
        content: "Read the quoted post",
        published: new Date(),
      },
    ]);

    const json = await getObjectJson(quotePostId);

    expect(json).toMatchObject({ content: contentHtml });
  });

  it("emits FEP-044f quote and quote policy fields", async () => {
    const account = await createAccount({ username: "quote-author" });
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotePostId = crypto.randomUUID() as Uuid;
    const quoteAuthorizationIri = `https://remote.test/objects/fep-quote-target/quote_authorizations/${quotePostId}`;

    await db.insert(posts).values([
      {
        id: quotedPostId,
        iri: "https://remote.test/objects/fep-quote-target",
        type: "Note",
        accountId: account.id as Uuid,
        visibility: "public",
        contentHtml: "<p>Quoted post</p>",
        content: "Quoted post",
        published: new Date(),
      },
      {
        id: quotePostId,
        iri: `https://hollo.test/@quote-author/${quotePostId}`,
        type: "Note",
        accountId: account.id as Uuid,
        quoteTargetId: quotedPostId,
        quoteTargetIri: "https://remote.test/objects/fep-quote-target",
        quoteState: "accepted",
        quoteAuthorizationIri,
        visibility: "public",
        contentHtml: "<p>My take</p>",
        content: "My take",
        published: new Date(),
      },
    ]);

    const json = await getObjectJson(quotePostId);

    expect(json).toMatchObject({
      quote: "https://remote.test/objects/fep-quote-target",
      quoteUrl: "https://remote.test/objects/fep-quote-target",
      quoteAuthorization: quoteAuthorizationIri,
      interactionPolicy: {
        canQuote: {
          automaticApproval: "as:Public",
        },
      },
    });
  });

  it.each([
    ["pending", "followers", "public"],
    ["pending", "nobody", "public"],
    ["pending", null, "public"],
    ["pending", "public", "private"],
    ["pending", "public", "direct"],
    ["rejected", "public", "public"],
    ["revoked", "public", "public"],
    ["unauthorized", "public", "public"],
  ] as const)(
    "omits quote fields for %s quotes with %s policy on %s targets",
    async (quoteState, quoteApprovalPolicy, visibility) => {
      expect.assertions(3);

      const account = await createAccount({ username: "quote-author" });
      const quotedPostId = crypto.randomUUID() as Uuid;
      const quotePostId = crypto.randomUUID() as Uuid;

      await db.insert(posts).values([
        {
          id: quotedPostId,
          iri: "https://remote.test/objects/inactive-quote-target",
          type: "Note",
          accountId: account.id as Uuid,
          visibility,
          quoteApprovalPolicy,
          contentHtml: "<p>Quoted post</p>",
          content: "Quoted post",
          published: new Date(),
        },
        {
          id: quotePostId,
          iri: `https://hollo.test/@quote-author/${quotePostId}`,
          type: "Note",
          accountId: account.id as Uuid,
          quoteTargetId: quotedPostId,
          quoteTargetIri: "https://remote.test/objects/inactive-quote-target",
          quoteState,
          quoteApprovalPolicy: "public",
          visibility: "public",
          contentHtml: "<p>My inactive quote</p>",
          content: "My inactive quote",
          published: new Date(),
        },
      ]);

      const json = await getObjectJson(quotePostId);

      expect(json).not.toHaveProperty("quote");
      expect(json).not.toHaveProperty("quoteUrl");
      expect(JSON.stringify(json)).not.toContain("inactive-quote-target");
    },
  );

  it.each(["public", "unlisted"] as const)(
    "publishes only quoteUrl while a %s target's automatic approval is pending",
    async (visibility) => {
      const account = await createAccount({ username: "quote-author" });
      const quotedPostId = crypto.randomUUID() as Uuid;
      const quotePostId = crypto.randomUUID() as Uuid;
      const targetIri = "https://remote.test/objects/pending-target";
      const storedIri = `${targetIri}?original`;
      const targetUrl = "https://remote.test/@author/1";
      const contentHtml =
        visibility === "public"
          ? "<p>My pending quote</p>"
          : `<p>Read <a href="${targetUrl}">the original</a></p>`;
      await db.insert(posts).values([
        {
          id: quotedPostId,
          iri: targetIri,
          url: targetUrl,
          type: "Note",
          accountId: account.id as Uuid,
          visibility,
          quoteApprovalPolicy: "public",
          contentHtml: "<p>Quoted post</p>",
          published: new Date(),
        },
        {
          id: quotePostId,
          iri: `https://hollo.test/@quote-author/${quotePostId}`,
          type: "Note",
          accountId: account.id as Uuid,
          visibility: "public",
          quoteTargetId: quotedPostId,
          quoteTargetIri: visibility === "public" ? storedIri : null,
          quoteState: "pending",
          quoteApprovalPolicy: "nobody",
          contentHtml,
          language: "en",
          tags: { example: "https://hollo.test/tags/example" },
          published: new Date(),
        },
      ]);

      const json = (await getObjectJson(quotePostId)) as Record<
        string,
        unknown
      >;
      expect(json.quoteUrl).toBe(
        visibility === "public" ? storedIri : targetIri,
      );
      expect(json).not.toHaveProperty("quote");
      expect(json).not.toHaveProperty("quoteAuthorization");
      expect(json.content).toBe(contentHtml);
      expect(json.contentMap).toEqual({ en: contentHtml });
      const tags =
        json.tag == null ? [] : Array.isArray(json.tag) ? json.tag : [json.tag];
      expect(tags).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "Link", href: targetIri }),
        ]),
      );
      expect(tags).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "Hashtag", name: "example" }),
        ]),
      );

      // A retained IRI alone cannot establish the target's approval policy.
      await db.delete(posts).where(eq(posts.id, quotedPostId));
      const orphan = await getObjectJson(quotePostId);
      expect(orphan).not.toHaveProperty("quoteUrl");
    },
  );

  it("emits author-only quote policy for private statuses", async () => {
    expect.assertions(1);

    const account = await createAccount({ username: "quote-author" });
    const postId = crypto.randomUUID() as Uuid;

    await db.insert(posts).values({
      id: postId,
      iri: `https://hollo.test/@quote-author/${postId}`,
      type: "Note",
      accountId: account.id as Uuid,
      visibility: "private",
      quoteApprovalPolicy: "followers",
      contentHtml: "<p>Followers cannot quote this</p>",
      content: "Followers cannot quote this",
      published: new Date(),
    });

    const json = await getObjectJsonWithContext(postId, {
      getFollowersUri: (handle: string) =>
        new URL(`https://hollo.test/@${handle}/followers`),
    } as Context<unknown>);

    expect(json).toMatchObject({
      interactionPolicy: {
        canQuote: {
          automaticApproval: "https://hollo.test/@quote-author",
        },
      },
    });
  });
});

describe("persistPost quotes", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  it("persists quote targets from the FEP-044f quote property", async () => {
    const author = await seedRemoteAccount("quote-author");
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotedPostIri = "https://remote.test/objects/quoted-with-fep";

    await db.insert(posts).values({
      id: quotedPostId,
      iri: quotedPostIri,
      type: "Note",
      accountId: author.id,
      visibility: "public",
      contentHtml: "<p>Quoted post</p>",
      content: "Quoted post",
      published: new Date(),
    });

    const persisted = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/objects/quote-with-fep"),
        attribution: createPerson(author),
        quote: new URL(quotedPostIri),
        to: PUBLIC_COLLECTION,
        content: "<p>Quote post</p>",
      }),
      "https://hollo.test",
    );

    expect(persisted?.quoteTargetId).toBe(quotedPostId);
    expect(persisted?.quoteTargetIri).toBe(quotedPostIri);
    expect(persisted?.quoteState).toBe("accepted");
  });

  it("does not approve a quoteUrl-only remote quote based on public policy", async () => {
    const author = await seedRemoteAccount("quote-author");
    const quoter = await seedRemoteAccount("quote-quoter");
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotedPostIri = "https://remote.test/objects/legacy-pending-target";
    await db.insert(posts).values({
      id: quotedPostId,
      iri: quotedPostIri,
      type: "Note",
      accountId: author.id,
      visibility: "public",
      quoteApprovalPolicy: "public",
      published: new Date(),
    });
    const persisted = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/objects/legacy-pending-quote"),
        attribution: createPerson(quoter),
        quoteUrl: new URL(quotedPostIri),
        to: PUBLIC_COLLECTION,
        content: "<p>Pending quote</p>",
      }),
      "https://hollo.test",
    );
    expect(persisted?.quoteTargetId).toBe(quotedPostId);
    expect(persisted?.quoteState).toBe("unauthorized");
    expect(persisted?.quoteAuthorizationIri).toBeNull();
  });

  it("does not accept quotes with forged quote authorization", async () => {
    expect.assertions(3);

    const author = await seedRemoteAccount("quote-author");
    const quoter = await seedRemoteAccount("quote-quoter");
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotedPostIri = "https://remote.test/objects/quoted-forged-auth";
    const quotePostIri = "https://remote.test/objects/quote-forged-auth";
    const quoteAuthorizationIri = `${quotedPostIri}/quote_authorizations/forged`;

    await db.insert(posts).values({
      id: quotedPostId,
      iri: quotedPostIri,
      type: "Note",
      accountId: author.id,
      visibility: "public",
      contentHtml: "<p>Quoted post</p>",
      content: "Quoted post",
      published: new Date(),
    });

    const persisted = await persistPost(
      db,
      new Note({
        id: new URL(quotePostIri),
        attribution: createPerson(quoter),
        quote: new URL(quotedPostIri),
        quoteAuthorization: new QuoteAuthorization({
          id: new URL(quoteAuthorizationIri),
          attribution: new URL(quoter.iri),
          interactingObject: new URL(quotePostIri),
          interactionTarget: new URL(quotedPostIri),
        }),
        to: PUBLIC_COLLECTION,
        content: "<p>Quote post</p>",
      }),
      "https://hollo.test",
    );

    expect(persisted?.quoteTargetId).toBe(quotedPostId);
    expect(persisted?.quoteState).toBe("unauthorized");
    expect(persisted?.quoteAuthorizationIri).toBeNull();
  });

  it("preserves accepted quote authorization during later updates", async () => {
    expect.assertions(3);

    const author = await seedRemoteAccount("quote-author");
    const quoter = await seedRemoteAccount("quote-quoter");
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotePostId = crypto.randomUUID() as Uuid;
    const quotedPostIri = "https://remote.test/objects/quoted-later-update";
    const quotePostIri = "https://remote.test/objects/quote-later-update";
    const quoteAuthorizationIri = `${quotedPostIri}/quote_authorizations/${quotePostId}`;

    await db.insert(posts).values([
      {
        id: quotedPostId,
        iri: quotedPostIri,
        type: "Note",
        accountId: author.id,
        visibility: "public",
        contentHtml: "<p>Quoted post</p>",
        content: "Quoted post",
        published: new Date(),
      },
      {
        id: quotePostId,
        iri: quotePostIri,
        type: "Note",
        accountId: quoter.id,
        quoteTargetId: quotedPostId,
        quoteTargetIri: quotedPostIri,
        quoteState: "accepted",
        quoteAuthorizationIri,
        visibility: "public",
        contentHtml: "<p>Original quote</p>",
        content: "Original quote",
        published: new Date(),
      },
    ]);

    const persisted = await persistPost(
      db,
      new Note({
        id: new URL(quotePostIri),
        attribution: createPerson(quoter),
        quote: new URL(quotedPostIri),
        to: PUBLIC_COLLECTION,
        content: "<p>Updated quote</p>",
      }),
      "https://hollo.test",
    );

    expect(persisted?.quoteState).toBe("accepted");
    expect(persisted?.quoteAuthorizationIri).toBe(quoteAuthorizationIri);
    expect(persisted?.contentHtml).toBe("<p>Updated quote</p>");
  });

  it("preserves accepted legacy quotes during later updates", async () => {
    expect.assertions(3);

    const author = await seedRemoteAccount("quote-author");
    const quoter = await seedRemoteAccount("quote-quoter");
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotePostId = crypto.randomUUID() as Uuid;
    const quotedPostIri = "https://remote.test/objects/quoted-legacy-update";
    const quotePostIri = "https://remote.test/objects/quote-legacy-update";

    await db.insert(posts).values([
      {
        id: quotedPostId,
        iri: quotedPostIri,
        type: "Note",
        accountId: author.id,
        visibility: "public",
        contentHtml: "<p>Quoted post</p>",
        content: "Quoted post",
        published: new Date(),
      },
      {
        id: quotePostId,
        iri: quotePostIri,
        type: "Note",
        accountId: quoter.id,
        quoteTargetId: quotedPostId,
        quoteTargetIri: quotedPostIri,
        quoteState: "accepted",
        quoteAuthorizationIri: null,
        visibility: "public",
        contentHtml: "<p>Original quote</p>",
        content: "Original quote",
        published: new Date(),
      },
    ]);

    const persisted = await persistPost(
      db,
      new Note({
        id: new URL(quotePostIri),
        attribution: createPerson(quoter),
        quote: new URL(quotedPostIri),
        to: PUBLIC_COLLECTION,
        content: "<p>Updated quote</p>",
      }),
      "https://hollo.test",
    );

    expect(persisted?.quoteState).toBe("accepted");
    expect(persisted?.quoteAuthorizationIri).toBeNull();
    expect(persisted?.contentHtml).toBe("<p>Updated quote</p>");
  });

  it("persists explicit public automatic quote approval", async () => {
    const author = await seedRemoteAccount("quote-author");
    const persisted = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/objects/public-quote-policy"),
        attribution: createPerson(author),
        interactionPolicy: new InteractionPolicy({
          canQuote: new InteractionRule({
            automaticApproval: PUBLIC_COLLECTION,
          }),
        }),
        to: PUBLIC_COLLECTION,
        content: "<p>Public quote policy</p>",
      }),
      "https://hollo.test",
    );
    expect(persisted?.quoteApprovalPolicy).toBe("public");
  });

  it("stores no quote approval policy when no interaction policy exists", async () => {
    const author = await seedRemoteAccount("quote-author");

    const persisted = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/objects/default-quote-policy"),
        attribution: createPerson(author),
        to: PUBLIC_COLLECTION,
        content: "<p>Default quote policy</p>",
      }),
      "https://hollo.test",
    );

    expect(persisted?.quoteApprovalPolicy).toBeNull();
  });

  it("does not treat manual-only quote approval as public", async () => {
    const author = await seedRemoteAccount("quote-author");

    const persisted = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/objects/manual-quote-policy"),
        attribution: createPerson(author),
        interactionPolicy: new InteractionPolicy({
          canQuote: new InteractionRule({
            manualApproval: PUBLIC_COLLECTION,
          }),
        }),
        to: PUBLIC_COLLECTION,
        content: "<p>Manual quote policy</p>",
      }),
      "https://hollo.test",
    );

    expect(persisted?.quoteApprovalPolicy).toBe("nobody");
  });

  it("persists followers-only automatic quote approval", async () => {
    const author = await seedRemoteAccount("quote-author");

    const persisted = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/objects/followers-quote-policy"),
        attribution: createPerson(author),
        interactionPolicy: new InteractionPolicy({
          canQuote: new InteractionRule({
            automaticApproval: new URL(author.followersUrl!),
          }),
        }),
        to: PUBLIC_COLLECTION,
        content: "<p>Followers quote policy</p>",
      }),
      "https://hollo.test",
    );

    expect(persisted?.quoteApprovalPolicy).toBe("followers");
  });
  it("keeps the legacy path for policies without a canQuote rule", async () => {
    const author = await seedRemoteAccount("quote-author");

    const persisted = await persistPost(
      db,
      new Note({
        id: new URL("https://remote.test/objects/partial-policy"),
        attribution: createPerson(author),
        // GoToSocial may advertise only some sub-policies.
        interactionPolicy: new InteractionPolicy({
          canLike: new InteractionRule({
            automaticApproval: PUBLIC_COLLECTION,
          }),
        }),
        to: PUBLIC_COLLECTION,
        content: "<p>Partial interaction policy</p>",
      }),
      "https://hollo.test",
    );

    expect(persisted?.quoteApprovalPolicy).toBeNull();
  });
});

describe("persistPost quote authorization verification", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  const { contextLoader } = federation.createContext(
    new URL("https://hollo.test"),
    undefined,
  );

  function createLoader(documents: Record<string, unknown>): DocumentLoader {
    return async (url, options) => {
      const document = documents[url];
      if (document != null) {
        return { contextUrl: null, document, documentUrl: url };
      }
      if (new URL(url).hostname.endsWith(".test")) {
        throw Object.assign(new Error(`HTTP 404: ${url}`), {
          response: new Response(null, { status: 404 }),
        });
      }
      return await contextLoader(url, options);
    };
  }

  async function seedQuote(slug: string) {
    const author = await seedRemoteAccount("quote-author");
    const quoter = await seedRemoteAccount("quote-quoter");
    const quotedPostId = crypto.randomUUID() as Uuid;
    const quotedPostIri = `https://remote.test/objects/quoted-${slug}`;
    const quotePostIri = `https://remote.test/objects/quote-${slug}`;
    await db.insert(posts).values({
      id: quotedPostId,
      iri: quotedPostIri,
      type: "Note",
      accountId: author.id,
      visibility: "public",
      contentHtml: "<p>Quoted post</p>",
      content: "Quoted post",
      published: new Date(),
    });
    return { author, quoter, quotedPostId, quotedPostIri, quotePostIri };
  }

  async function authorizationDocument(values: {
    id: string;
    attribution: string;
    interactingObject: string;
    interactionTarget: string;
  }): Promise<unknown> {
    return await new QuoteAuthorization({
      id: new URL(values.id),
      attribution: new URL(values.attribution),
      interactingObject: new URL(values.interactingObject),
      interactionTarget: new URL(values.interactionTarget),
    }).toJsonLd({ contextLoader });
  }

  it("accepts a quote whose dereferenced authorization matches", async () => {
    const { author, quoter, quotedPostId, quotedPostIri, quotePostIri } =
      await seedQuote("valid-auth");
    const authorizationIri = `${quotedPostIri}/quote_authorizations/1`;
    const documentLoader = vi.fn(
      createLoader({
        [authorizationIri]: await authorizationDocument({
          id: authorizationIri,
          attribution: author.iri,
          interactingObject: quotePostIri,
          interactionTarget: quotedPostIri,
        }),
      }),
    );

    const persisted = await persistPost(
      db,
      new Note({
        id: new URL(quotePostIri),
        attribution: createPerson(quoter),
        quote: new URL(quotedPostIri),
        quoteAuthorization: new URL(authorizationIri),
        to: PUBLIC_COLLECTION,
        content: "<p>Quote post</p>",
      }),
      "https://hollo.test",
      { documentLoader },
    );

    expect(documentLoader.mock.calls.map(([url]) => url)).toContain(
      authorizationIri,
    );
    expect(persisted?.quoteTargetId).toBe(quotedPostId);
    expect(persisted?.quoteState).toBe("accepted");
    expect(persisted?.quoteAuthorizationIri).toBe(authorizationIri);
  });

  it("does not trust an embedded authorization that cannot be dereferenced", async () => {
    const { author, quoter, quotedPostIri, quotePostIri } =
      await seedQuote("embedded-auth");
    const authorizationIri = `${quotedPostIri}/quote_authorizations/1`;

    const persisted = await persistPost(
      db,
      new Note({
        id: new URL(quotePostIri),
        attribution: createPerson(quoter),
        quote: new URL(quotedPostIri),
        // Every field matches, but nothing proves the target author made it.
        quoteAuthorization: new QuoteAuthorization({
          id: new URL(authorizationIri),
          attribution: new URL(author.iri),
          interactingObject: new URL(quotePostIri),
          interactionTarget: new URL(quotedPostIri),
        }),
        to: PUBLIC_COLLECTION,
        content: "<p>Quote post</p>",
      }),
      "https://hollo.test",
      { documentLoader: createLoader({}) },
    );

    expect(persisted?.quoteState).toBe("unauthorized");
    expect(persisted?.quoteAuthorizationIri).toBeNull();
  });

  it("rejects an authorization hosted on another origin", async () => {
    const { author, quoter, quotedPostIri, quotePostIri } =
      await seedQuote("cross-origin-auth");
    const authorizationIri = "https://attacker.test/quote_authorizations/1";
    const documentLoader = vi.fn(
      createLoader({
        [authorizationIri]: await authorizationDocument({
          id: authorizationIri,
          attribution: author.iri,
          interactingObject: quotePostIri,
          interactionTarget: quotedPostIri,
        }),
      }),
    );

    const persisted = await persistPost(
      db,
      new Note({
        id: new URL(quotePostIri),
        attribution: createPerson(quoter),
        quote: new URL(quotedPostIri),
        quoteAuthorization: new URL(authorizationIri),
        to: PUBLIC_COLLECTION,
        content: "<p>Quote post</p>",
      }),
      "https://hollo.test",
      { documentLoader },
    );

    expect(documentLoader.mock.calls.map(([url]) => url)).not.toContain(
      authorizationIri,
    );
    expect(persisted?.quoteState).toBe("unauthorized");
    expect(persisted?.quoteAuthorizationIri).toBeNull();
  });
});

describe("Remote poll expiry task dispatch", () => {
  beforeEach(cleanDatabase);
  it("schedules only actual expiry changes and retains committed updates on enqueue failure", async () => {
    const author = await seedRemoteAccount("poll-author");
    const voter = await createAccount();
    const { createExpiredPollPost } = await import("../../tests/helpers/poll");
    const p = await createExpiredPollPost(
      author.id,
      new Date("2026-01-01T00:01:00Z"),
    );
    const row = await db.query.posts.findFirst({
      where: { id: { eq: p.postId } },
    });
    await db.insert(pollVotes).values({
      pollId: p.pollId,
      accountId: voter.id as Uuid,
      optionIndex: 0,
    });
    const { pollNotifications } = await import("./federation");
    const enqueue = vi
      .spyOn(pollNotifications, "enqueue")
      .mockRejectedValue(new Error("queue offline"));
    try {
      const question = (expires: Date) =>
        new Question({
          id: new URL(row!.iri),
          attribution: createPerson(author),
          content: "Pick one",
          exclusiveOptions: [
            new Note({ name: "First option" }),
            new Note({ name: "Second option" }),
          ],
          endTime: toTemporalInstant(expires),
          to: PUBLIC_COLLECTION,
        });
      await persistPost(
        db,
        question(new Date("2026-01-01T00:01:00Z")),
        "https://hollo.test",
        {
          account: author,
        },
      );
      expect(enqueue).not.toHaveBeenCalled();
      const expires = new Date("2026-01-01T00:02:00Z");
      await persistPost(db, question(expires), "https://hollo.test", {
        account: author,
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue.mock.calls[0][1]).toBe(p.pollId);
      expect(
        (await db.query.polls.findFirst({ where: { id: { eq: p.pollId } } }))
          ?.expires,
      ).toEqual(expires);
      await persistPost(db, question(expires), "https://hollo.test", {
        account: author,
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
    } finally {
      enqueue.mockRestore();
    }
  });
});

describe("persistPost impolite quotes", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  async function seedTarget(
    policy: "public" | "followers" | "nobody" | null = "public",
    visibility: "public" | "unlisted" | "private" | "direct" = "public",
  ) {
    const owner = await createAccount({ username: "impolite-author" });
    const id = crypto.randomUUID() as Uuid;
    const iri = `https://hollo.test/@impolite-author/${id}`;
    await db.insert(posts).values({
      id,
      iri,
      type: "Note",
      accountId: owner.id as Uuid,
      visibility,
      quoteApprovalPolicy: policy,
      contentHtml: "<p>Original</p>",
      published: new Date(),
    });
    return { id, iri, accountId: owner.id as Uuid };
  }

  function quoteNote(
    quoter: Parameters<typeof createPerson>[0],
    targetIri: string,
    overrides: ConstructorParameters<typeof Note>[0] = {},
  ) {
    return new Note({
      id: new URL("https://remote.test/objects/impolite-quote"),
      attribution: createPerson(quoter),
      quoteUrl: new URL(targetIri),
      to: PUBLIC_COLLECTION,
      content: "<p>Quote</p>",
      ...overrides,
    });
  }

  it.each([
    ["public", "public"],
    ["public", "unlisted"],
    [null, "public"],
    [null, "unlisted"],
  ] as const)(
    "accepts %s policy on %s local targets",
    async (policy, visibility) => {
      const target = await seedTarget(policy, visibility);
      const quoter = await seedRemoteAccount("impolite-quoter");
      const quote = await persistPost(
        db,
        quoteNote(quoter, target.iri),
        "https://hollo.test",
      );
      expect(quote?.quoteState).toBe("accepted");
      expect(quote?.quoteTargetId).toBe(target.id);
      expect(quote?.quoteAuthorizationIri).toBe(
        getQuoteAuthorizationIri(target, quote!),
      );
      expect(
        (await db.query.posts.findFirst({ where: { id: { eq: target.id } } }))
          ?.quotesCount,
      ).toBe(1);

      const edited = await persistPost(
        db,
        quoteNote(quoter, target.iri, { content: "<p>Edited</p>" }),
        "https://hollo.test",
      );
      expect(edited?.id).toBe(quote?.id);
      expect(edited?.quoteAuthorizationIri).toBe(quote?.quoteAuthorizationIri);
    },
  );

  it.each([
    ["followers", "public"],
    ["nobody", "public"],
    ["public", "private"],
    ["public", "direct"],
    [null, "private"],
    [null, "direct"],
  ] as const)(
    "does not accept %s policy on %s targets without approval",
    async (policy, visibility) => {
      const target = await seedTarget(policy, visibility);
      const quoter = await seedRemoteAccount("impolite-quoter");
      await db.insert(follows).values({
        iri: `${quoter.iri}#follow`,
        followingId: target.accountId,
        followerId: quoter.id,
        approved: new Date(),
      });
      const quote = await persistPost(
        db,
        quoteNote(quoter, target.iri),
        "https://hollo.test",
      );
      expect(quote?.quoteState).toBe("unauthorized");
      expect(quote?.quoteAuthorizationIri).toBeNull();
      expect(
        (await db.query.posts.findFirst({ where: { id: { eq: target.id } } }))
          ?.quotesCount,
      ).toBe(0);
    },
  );

  it.each([null, "public"] as const)(
    "does not approve a local boost wrapper with %s policy",
    async (policy) => {
      const target = await seedTarget(policy);
      const originalAuthor = await seedRemoteAccount("original-author");
      const originalId = crypto.randomUUID() as Uuid;
      await db.insert(posts).values({
        id: originalId,
        iri: "https://remote.test/objects/boosted-original",
        type: "Note",
        accountId: originalAuthor.id,
        visibility: "public",
        quoteApprovalPolicy: policy,
        contentHtml: "<p>Remote original</p>",
        published: new Date(),
      });
      await db
        .update(posts)
        .set({ sharingId: originalId })
        .where(eq(posts.id, target.id));
      const quoter = await seedRemoteAccount("impolite-quoter");
      const quote = await persistPost(
        db,
        quoteNote(quoter, target.iri),
        "https://hollo.test",
      );
      expect(quote?.quoteState).toBe("unauthorized");
      expect(quote?.quoteAuthorizationIri).toBeNull();
      expect(
        (await db.query.posts.findFirst({ where: { id: { eq: target.id } } }))
          ?.quotesCount,
      ).toBe(0);
      expect(await db.query.notifications.findMany()).toHaveLength(0);
    },
  );

  it.each(["author", "quoter"])(
    "does not accept when the %s blocks the other account",
    async (blocker) => {
      const target = await seedTarget();
      const quoter = await seedRemoteAccount("impolite-quoter");
      await db.insert(blocks).values({
        accountId: blocker === "author" ? target.accountId : quoter.id,
        blockedAccountId: blocker === "author" ? quoter.id : target.accountId,
      });
      const quote = await persistPost(
        db,
        quoteNote(quoter, target.iri),
        "https://hollo.test",
      );
      expect(quote?.quoteState).toBe("unauthorized");
      expect(quote?.quoteAuthorizationIri).toBeNull();
    },
  );

  it("does not grant an authorization to a quote hosted on another actor's origin", async () => {
    const target = await seedTarget();
    const quoter = await seedRemoteAccount("impolite-quoter");
    const quote = await persistPost(
      db,
      quoteNote(quoter, target.iri, { id: new URL("https://evil.test/quote") }),
      "https://hollo.test",
    );
    expect(quote?.quoteState).toBe("unauthorized");
    expect(quote?.quoteAuthorizationIri).toBeNull();
  });

  // Wire shapes modeled on Misskey's ApRendererService and contexts.ts,
  // rather than captured live traffic. Test each fallback independently.
  it.each(["_misskey_quote", "quoteUrl", "quote", "tag"])(
    "accepts the %s wire representation",
    async (field) => {
      const target = await seedTarget();
      const quoter = await seedRemoteAccount("impolite-quoter");
      const note = await Note.fromJsonLd({
        "@context": [
          "https://www.w3.org/ns/activitystreams",
          {
            _misskey_quote: "https://misskey-hub.net/ns#_misskey_quote",
            quoteUrl: "as:quoteUrl",
            quote: { "@id": "https://w3id.org/fep/044f#quote", "@type": "@id" },
          },
        ],
        id: "https://remote.test/objects/impolite-quote",
        type: "Note",
        attributedTo: await createPerson(quoter).toJsonLd(),
        to: PUBLIC_COLLECTION.href,
        content: "<p>Quote</p>",
        [field]:
          field === "tag"
            ? [
                {
                  type: "Link",
                  mediaType: "application/activity+json",
                  href: target.iri,
                },
              ]
            : target.iri,
      });
      const quote = await persistPost(db, note, "https://hollo.test");
      expect(quote?.quoteState).toBe("accepted");
      expect(quote?.quoteTargetId).toBe(target.id);
    },
  );

  it("uses the actual row id for authorizations after concurrent first persists", async () => {
    const target = await seedTarget();
    const quoter = await seedRemoteAccount("impolite-quoter");
    const results = await Promise.all([
      persistPost(db, quoteNote(quoter, target.iri), "https://hollo.test"),
      persistPost(db, quoteNote(quoter, target.iri), "https://hollo.test"),
    ]);
    const quote = await db.query.posts.findFirst({
      where: { iri: { eq: "https://remote.test/objects/impolite-quote" } },
    });
    expect(quote?.quoteState).toBe("accepted");
    expect(results[0]?.id).toBe(results[1]?.id);
    expect(quote?.quoteAuthorizationIri).toBe(
      getQuoteAuthorizationIri(target, quote!),
    );
    const response = await federation.fetch(
      new Request(quote!.quoteAuthorizationIri!, {
        headers: { Accept: "application/activity+json" },
      }),
      { contextData: undefined },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      type: "QuoteAuthorization",
      interactingObject: quote?.iri,
      interactionTarget: target.iri,
      attributedTo: "https://hollo.test/@impolite-author",
    });
  });

  it.each([false, true])(
    "preserves revocation during an update with a stamp: %s",
    async (withStamp) => {
      const target = await seedTarget();
      const quoter = await seedRemoteAccount("impolite-quoter");
      const quote = await persistPost(
        db,
        quoteNote(quoter, target.iri),
        "https://hollo.test",
      );
      await db
        .update(posts)
        .set({ quoteState: "revoked", quoteAuthorizationIri: null })
        .where(eq(posts.id, quote!.id));
      await db
        .update(posts)
        .set({ quotesCount: 0 })
        .where(eq(posts.id, target.id));
      const loader = vi.fn(async () => {
        throw new Error("Revoked stamps must not be fetched");
      });
      const updated = await persistPost(
        db,
        quoteNote(quoter, target.iri, {
          content: "<p>Edited after revocation</p>",
          quoteAuthorization: withStamp
            ? new URL(quote!.quoteAuthorizationIri!)
            : null,
        }),
        "https://hollo.test",
        { documentLoader: loader },
      );
      expect(updated?.quoteState).toBe("revoked");
      expect(updated?.quoteAuthorizationIri).toBeNull();
      expect(updated?.contentHtml).toBe("<p>Edited after revocation</p>");
      expect(loader).not.toHaveBeenCalled();
      expect(
        (await db.query.posts.findFirst({ where: { id: { eq: target.id } } }))
          ?.quotesCount,
      ).toBe(0);
    },
  );

  it("does not carry revocation to a different quote target", async () => {
    const target = await seedTarget();
    const quoter = await seedRemoteAccount("impolite-quoter");
    const quote = await persistPost(
      db,
      quoteNote(quoter, target.iri),
      "https://hollo.test",
    );
    await db
      .update(posts)
      .set({ quoteState: "revoked", quoteAuthorizationIri: null })
      .where(eq(posts.id, quote!.id));
    const nextId = crypto.randomUUID() as Uuid;
    const nextIri = `https://hollo.test/@impolite-author/${nextId}`;
    await db.insert(posts).values({
      id: nextId,
      iri: nextIri,
      accountId: target.accountId,
      type: "Note",
      visibility: "unlisted",
      quoteApprovalPolicy: "public",
      published: new Date(),
    });
    const updated = await persistPost(
      db,
      quoteNote(quoter, nextIri),
      "https://hollo.test",
    );
    expect(updated?.quoteState).toBe("accepted");
    expect(updated?.quoteAuthorizationIri).toBe(
      getQuoteAuthorizationIri({ iri: nextIri }, quote!),
    );
    expect(
      (await db.query.posts.findFirst({ where: { id: { eq: target.id } } }))
        ?.quotesCount,
    ).toBe(0);
    expect(
      (await db.query.posts.findFirst({ where: { id: { eq: nextId } } }))
        ?.quotesCount,
    ).toBe(1);
  });

  it("counts an impolite quote discovered through an Announce", async () => {
    const target = await seedTarget();
    const quoter = await seedRemoteAccount("impolite-quoter");
    const booster = await seedRemoteAccount("impolite-booster");
    const boost = await persistSharingPost(
      db,
      createAnnounce(
        "https://remote.test/announces/impolite",
        createPerson(booster),
        quoteNote(quoter, target.iri),
      ),
      quoteNote(quoter, target.iri),
      "https://hollo.test",
    );
    expect(boost?.sharingId).not.toBeNull();
    expect(
      (await db.query.posts.findFirst({ where: { id: { eq: target.id } } }))
        ?.quotesCount,
    ).toBe(1);
  });

  it("preserves revoked remote quotes without applying their public policy", async () => {
    const author = await seedRemoteAccount("remote-author");
    const quoter = await seedRemoteAccount("impolite-quoter");
    const targetId = crypto.randomUUID() as Uuid;
    const targetIri = "https://remote.test/objects/remote-target";
    await db.insert(posts).values({
      id: targetId,
      iri: targetIri,
      accountId: author.id,
      type: "Note",
      visibility: "public",
      quoteApprovalPolicy: "public",
      published: new Date(),
    });
    const quote = await persistPost(
      db,
      quoteNote(quoter, targetIri),
      "https://hollo.test",
    );
    expect(quote?.quoteState).toBe("unauthorized");
    await db
      .update(posts)
      .set({ quoteState: "revoked" })
      .where(eq(posts.id, quote!.id));
    const updated = await persistPost(
      db,
      quoteNote(quoter, targetIri),
      "https://hollo.test",
    );
    expect(updated?.quoteState).toBe("revoked");
    expect(updated?.quoteAuthorizationIri).toBeNull();
  });

  it("keeps a revocation committed while a stamp is being verified", async () => {
    const target = await seedTarget();
    const quoter = await seedRemoteAccount("impolite-quoter");
    const quote = await persistPost(
      db,
      quoteNote(quoter, target.iri),
      "https://hollo.test",
    );
    const authorization = new QuoteAuthorization({
      id: new URL(quote!.quoteAuthorizationIri!),
      attribution: new URL("https://hollo.test/@impolite-author"),
      interactingObject: new URL(quote!.iri),
      interactionTarget: new URL(target.iri),
    });
    const loader: DocumentLoader = async (url) => {
      await db.transaction(async (tx) => {
        await tx
          .update(posts)
          .set({ quoteState: "revoked", quoteAuthorizationIri: null })
          .where(eq(posts.id, quote!.id));
        await tx
          .update(posts)
          .set({ quotesCount: 0 })
          .where(eq(posts.id, target.id));
      });
      return {
        documentUrl: url,
        contextUrl: null,
        document: await authorization.toJsonLd(),
      };
    };
    const updated = await persistPost(
      db,
      quoteNote(quoter, target.iri, {
        quoteAuthorization: new URL(quote!.quoteAuthorizationIri!),
      }),
      "https://hollo.test",
      { documentLoader: loader },
    );
    expect(updated?.quoteState).toBe("revoked");
    expect(updated?.quoteAuthorizationIri).toBeNull();
    expect(
      (await db.query.posts.findFirst({ where: { id: { eq: target.id } } }))
        ?.quotesCount,
    ).toBe(0);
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
        where: { iri: { eq: note.id!.href } },
      });
      expect(reply).toMatchObject({
        visibility: "direct",
        replyTargetId: null,
        inReplyToIri: parent.href,
      });
      expect(
        await db.query.notifications.findMany({
          where: {
            accountOwnerId: { eq: recipient.id },
            type: { eq: "mention" },
          },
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
        await db.query.posts.findFirst({
          where: { iri: { eq: note.id!.href } },
        }),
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
      await db.query.posts.findFirst({ where: { iri: { eq: note.id!.href } } }),
    ).toBeUndefined();
  });

  it("preserves the normal parent error when an Update has no stored post", async () => {
    const { ctx, create, note } = await createReply();
    const update = new Update({ actor: create.actorId, object: note });
    await expect(onPostUpdated(ctx, update)).rejects.toBeInstanceOf(FetchError);
    expect(
      await db.query.posts.findFirst({ where: { iri: { eq: note.id!.href } } }),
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
      where: { iri: { eq: parent.href } },
    });
    expect(savedParent).toMatchObject({
      visibility: "public",
      replyTargetId: null,
      inReplyToIri: ancestor.href,
    });
    expect(
      await db.query.posts.findFirst({ where: { iri: { eq: note.id!.href } } }),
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
        await db.query.posts.findFirst({
          where: { iri: { eq: note.id!.href } },
        }),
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
            (await db.query.posts.findFirst({ where: { id: { eq: id } } }))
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
      await db.query.posts.findFirst({ where: { iri: { eq: note.id!.href } } }),
    ).toMatchObject({ replyTargetId: null, inReplyToIri: target.href });
    expect(
      await db.query.notifications.findMany({
        where: {
          accountOwnerId: { eq: recipient.id },
          type: { eq: "mention" },
        },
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
      await db.query.posts.findFirst({ where: { iri: { eq: note.id!.href } } }),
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
    expect(response.status).toBe(202);
    expect(parentLoader.mock.calls.map(([url]) => url)).toContain(parent.href);
    const reply = await db.query.posts.findFirst({
      where: { iri: { eq: note.id!.href } },
    });
    expect(reply).toMatchObject({
      inReplyToIri: parent.href,
      replyTargetId: null,
    });
    expect(
      await db.query.notifications.findMany({
        where: {
          accountOwnerId: { eq: recipient.id },
          type: { eq: "mention" },
        },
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
      db.query.pollVotes.findMany({ where: { pollId: { eq: pollId } } });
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
        where: { iri: { eq: "https://remote.test/notes/reply-to-poll" } },
      }),
    ).toMatchObject({
      contentHtml: "I have a question",
      inReplyToIri: pollIri.href,
    });
    expect(
      await db.query.posts.findFirst({
        where: { iri: { eq: "https://remote.test/notes/bad-vote" } },
      }),
    ).toBeUndefined();
    expect(
      await db.query.posts.findFirst({
        where: { iri: { eq: "https://remote.test/notes/whitespace-vote" } },
      }),
    ).toBeUndefined();
    expect(
      await db.query.posts.findFirst({
        where: { iri: { eq: "https://remote.test/notes/markup-reply" } },
      }),
    ).toMatchObject({ inReplyToIri: pollIri.href });
    expect(
      await db.query.posts.findFirst({
        where: { iri: { eq: "https://remote.test/notes/translated-reply" } },
      }),
    ).toMatchObject({
      contentHtml: "A translated reply",
      language: "ko",
      inReplyToIri: pollIri.href,
    });
  });
});
