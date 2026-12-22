import { lookupObject, Note } from "@fedify/vocab";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase } from "../../../tests/helpers";
import {
  bearerAuthorization,
  createAccount,
  createOAuthApplication,
  getAccessToken,
} from "../../../tests/helpers/oauth";
import db from "../../db";
import app from "../../index";
import {
  accounts as accountsTable,
  follows,
  instances,
  media,
  mentions,
  type NewPost,
  polls,
  posts,
} from "../../schema";
import type { Uuid } from "../../uuid";

vi.mock("@fedify/vocab", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fedify/vocab")>()),
  lookupObject: vi.fn().mockResolvedValue(null),
}));

// Helper to create test posts for search tests
async function createTestPost(
  accountId: Uuid,
  overrides: Partial<NewPost> = {},
): Promise<Uuid> {
  const id = crypto.randomUUID() as Uuid;

  await db.insert(posts).values({
    id,
    iri: `https://hollo.test/posts/${id}`,
    type: "Note",
    accountId,
    visibility: "public",
    contentHtml: overrides.contentHtml ?? "<p>Test post content</p>",
    content: overrides.content ?? "Test post content",
    published: overrides.published ?? new Date(),
    ...overrides,
  });

  return id;
}

// Helper to create test media
async function createTestMedia(postId: Uuid): Promise<Uuid> {
  const id = crypto.randomUUID() as Uuid;

  await db.insert(media).values({
    id,
    postId,
    type: "image/png",
    url: `https://hollo.test/media/${id}.png`,
    width: 100,
    height: 100,
    thumbnailType: "image/png",
    thumbnailUrl: `https://hollo.test/media/${id}_thumb.png`,
    thumbnailWidth: 50,
    thumbnailHeight: 50,
  });

  return id;
}

// Helper to create test poll
async function createTestPoll(): Promise<Uuid> {
  const id = crypto.randomUUID() as Uuid;

  await db.insert(polls).values({
    id,
    multiple: false,
    votersCount: 0,
    expires: new Date(Date.now() + 86400000),
  });

  return id;
}

// Helper to create another account for testing from: operator
async function createOtherAccount(username: string): Promise<Uuid> {
  const id = crypto.randomUUID() as Uuid;

  await db
    .insert(instances)
    .values({ host: "other.test" })
    .onConflictDoNothing();

  await db.insert(accountsTable).values({
    id,
    iri: `https://other.test/@${username}`,
    instanceHost: "other.test",
    type: "Person",
    name: `Other: ${username}`,
    emojis: {},
    handle: `@${username}@other.test`,
    bioHtml: "",
    url: `https://other.test/@${username}`,
    protected: false,
    inboxUrl: `https://other.test/@${username}/inbox`,
  });

  return id;
}

describe("/api/v2/search", { concurrent: false }, () => {
  let client: Awaited<ReturnType<typeof createOAuthApplication>>;
  let account: Awaited<ReturnType<typeof createAccount>>;
  let accessToken: Awaited<ReturnType<typeof getAccessToken>>;

  beforeEach(async () => {
    await cleanDatabase();
    vi.mocked(lookupObject).mockClear();

    account = await createAccount({ generateKeyPair: true });
    client = await createOAuthApplication({
      scopes: ["read:search", "write"],
    });
    accessToken = await getAccessToken(client, account, [
      "read:search",
      "write",
    ]);
  });

  describe("post visibility", () => {
    it("uses the current viewer's author, follow, and recipient permissions", async () => {
      const approvedAuthor = await createOtherAccount("approved");
      const pendingAuthor = await createOtherAccount("pending");
      const otherAuthor = await createOtherAccount("other");
      await db.insert(follows).values(
        [approvedAuthor, pendingAuthor].map((followingId) => ({
          iri: `https://hollo.test/follows/${followingId}`,
          followerId: account.id,
          followingId,
          approved: followingId === approvedAuthor ? new Date() : null,
        })),
      );

      const publicPost = await createTestPost(otherAuthor);
      const unlistedPost = await createTestPost(otherAuthor, {
        visibility: "unlisted",
      });
      const ownPost = await createTestPost(account.id, {
        visibility: "direct",
      });
      const followedPost = await createTestPost(approvedAuthor, {
        visibility: "private",
      });
      const pendingPost = await createTestPost(pendingAuthor, {
        visibility: "private",
      });
      await createTestPost(otherAuthor, { visibility: "private" });
      await createTestPost(approvedAuthor, { visibility: "direct" });
      await createTestPost(account.id, { sharingId: publicPost });
      const privateMention = await createTestPost(otherAuthor, {
        visibility: "private",
      });
      const directMention = await createTestPost(otherAuthor, {
        visibility: "direct",
      });
      await db.insert(mentions).values(
        [privateMention, directMention].map((postId) => ({
          postId,
          accountId: account.id,
        })),
      );

      const search = async () => {
        const response = await app.request(
          "/api/v2/search?q=Test+post+content",
          {
            headers: { authorization: bearerAuthorization(accessToken) },
          },
        );
        expect(response.status).toBe(200);
        const json = await response.json();
        return new Set(
          json.statuses.map((status: { id: string }) => status.id),
        );
      };
      const allowed = [
        publicPost,
        unlistedPost,
        ownPost,
        followedPost,
        privateMention,
        directMention,
      ];
      expect(await search()).toEqual(new Set(allowed));

      await db
        .update(follows)
        .set({ approved: new Date() })
        .where(eq(follows.followingId, pendingAuthor));
      expect(await search()).toEqual(new Set([...allowed, pendingPost]));
    });

    it("applies visibility before paginating an author's results", async () => {
      const author = await createOtherAccount("paged");
      const visible = [
        await createTestPost(author),
        await createTestPost(author),
      ];
      await createTestPost(author, { visibility: "private" });
      await createTestPost(author, { visibility: "direct" });
      await createTestPost(account.id);

      const response = await app.request(
        `/api/v2/search?q=Test+post+content&type=statuses&account_id=${author}&offset=1&limit=2`,
        { headers: { authorization: bearerAuthorization(accessToken) } },
      );
      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json.statuses).toHaveLength(1);
      expect(visible).toContain(json.statuses[0].id);
    });

    it.each(["accounts", "hashtags", "statuses"])(
      "applies visibility to cached URLs for type=%s without requesting them again",
      async (type) => {
        const author = await createOtherAccount("cached");
        const visible = await createTestPost(author);
        const restricted = await createTestPost(author, {
          visibility: "direct",
        });
        for (const [id, expected] of [
          [visible, [visible]],
          [restricted, []],
        ] as const) {
          const url = encodeURIComponent(`https://hollo.test/posts/${id}`);
          const response = await app.request(
            `/api/v2/search?q=${url}&type=${type}&resolve=true`,
            { headers: { authorization: bearerAuthorization(accessToken) } },
          );
          expect(response.status).toBe(200);
          const json = await response.json();
          expect(
            json.statuses.map((status: { id: string }) => status.id),
          ).toEqual(expected);
        }
        expect(lookupObject).not.toHaveBeenCalled();
      },
    );

    it.each(["public", "direct"] as const)(
      "checks the visibility of a resolved %s post returned from storage",
      async (visibility) => {
        // Using an existing local post exercises persistPost's row reuse.
        const author = await createAccount({ username: "resolved-author" });
        const id = await createTestPost(author.id, { visibility });
        vi.mocked(lookupObject).mockResolvedValueOnce(
          new Note({ id: new URL(`https://hollo.test/posts/${id}`) }),
        );
        const response = await app.request(
          "/api/v2/search?q=https%3A%2F%2Fremote.test%2Fpost&type=statuses&resolve=true",
          { headers: { authorization: bearerAuthorization(accessToken) } },
        );
        expect(response.status).toBe(200);
        expect(lookupObject).toHaveBeenCalledTimes(1);
        const json = await response.json();
        expect(
          json.statuses.map((status: { id: string }) => status.id),
        ).toEqual(visibility === "public" ? [id] : []);
      },
    );

    it("includes only viewable quotes in the final result page", async () => {
      const author = await createOtherAccount("quoted");
      const viewableQuote = await createTestPost(author, {
        visibility: "unlisted",
      });
      const restrictedQuote = await createTestPost(author, {
        visibility: "private",
      });
      const content = {
        content: "quotefixture",
        contentHtml: "<p>quotefixture</p>",
      };
      const visible = await createTestPost(account.id, {
        ...content,
        quoteTargetId: viewableQuote,
      });
      const restricted = await createTestPost(account.id, {
        ...content,
        quoteTargetId: restrictedQuote,
      });
      const response = await app.request(
        "/api/v2/search?q=quotefixture&type=statuses",
        {
          headers: { authorization: bearerAuthorization(accessToken) },
        },
      );
      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json.statuses).toHaveLength(2);
      expect(json.statuses).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: visible,
            quote_id: viewableQuote,
            quote: expect.objectContaining({
              state: "accepted",
              quoted_status: expect.objectContaining({ id: viewableQuote }),
            }),
          }),
          expect.objectContaining({
            id: restricted,
            quote_id: null,
            quote: null,
          }),
        ]),
      );
    });
  });

  describe("limit parameter", () => {
    it("returns results respecting the limit parameter", async () => {
      expect.assertions(4);

      const response = await app.request("/api/v2/search?q=test&limit=5", {
        method: "GET",
        headers: {
          authorization: bearerAuthorization(accessToken),
        },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");

      const json = await response.json();
      expect(json.accounts.length).toBeLessThanOrEqual(5);
      expect(json.statuses.length).toBeLessThanOrEqual(5);
    });

    it("caps limit at 40 when a higher value is provided", async () => {
      expect.assertions(4);

      const response = await app.request("/api/v2/search?q=test&limit=100", {
        method: "GET",
        headers: {
          authorization: bearerAuthorization(accessToken),
        },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");

      const json = await response.json();
      expect(json.accounts.length).toBeLessThanOrEqual(40);
      expect(json.statuses.length).toBeLessThanOrEqual(40);
    });

    it("uses default limit of 20 when not specified", async () => {
      expect.assertions(4);

      const response = await app.request("/api/v2/search?q=test", {
        method: "GET",
        headers: {
          authorization: bearerAuthorization(accessToken),
        },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");

      const json = await response.json();
      expect(json.accounts.length).toBeLessThanOrEqual(20);
      expect(json.statuses.length).toBeLessThanOrEqual(20);
    });

    it("handles limit of 1 correctly", async () => {
      expect.assertions(4);

      const response = await app.request("/api/v2/search?q=test&limit=1", {
        method: "GET",
        headers: {
          authorization: bearerAuthorization(accessToken),
        },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");

      const json = await response.json();
      expect(json.accounts.length).toBeLessThanOrEqual(1);
      expect(json.statuses.length).toBeLessThanOrEqual(1);
    });

    it("treats limit of 0 as 1 (minimum limit)", async () => {
      expect.assertions(4);

      const response = await app.request("/api/v2/search?q=test&limit=0", {
        method: "GET",
        headers: {
          authorization: bearerAuthorization(accessToken),
        },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");

      const json = await response.json();
      expect(json.accounts.length).toBeLessThanOrEqual(1);
      expect(json.statuses.length).toBeLessThanOrEqual(1);
    });
  });

  describe("authentication", () => {
    it("returns 401 when no access token is provided", async () => {
      expect.assertions(2);

      const response = await app.request("/api/v2/search?q=test", {
        method: "GET",
      });

      expect(response.status).toBe(401);
      const json = await response.json();
      expect(json.error).toBe("unauthorized");
    });
  });

  describe("search operators", () => {
    it("filters by has:media operator", async () => {
      expect.assertions(4);

      // Create posts with and without media
      const postWithMediaId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Post with media</p>",
      });
      await createTestMedia(postWithMediaId);

      const postWithoutMediaId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Post without media</p>",
      });

      const response = await app.request(
        "/api/v2/search?q=has:media&type=statuses",
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).toContain(postWithMediaId);
      expect(statusIds).not.toContain(postWithoutMediaId);
      expect(json.statuses.length).toBeGreaterThanOrEqual(1);
    });

    it("filters by has:poll operator", async () => {
      expect.assertions(4);

      const pollId = await createTestPoll();
      const postWithPollId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Post with poll</p>",
        pollId,
      });

      const postWithoutPollId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Post without poll</p>",
      });

      const response = await app.request(
        "/api/v2/search?q=has:poll&type=statuses",
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).toContain(postWithPollId);
      expect(statusIds).not.toContain(postWithoutPollId);
      expect(json.statuses.length).toBeGreaterThanOrEqual(1);
    });

    it("filters by is:sensitive operator", async () => {
      expect.assertions(4);

      const sensitivePostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Sensitive post</p>",
        sensitive: true,
      });

      const normalPostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Normal post</p>",
        sensitive: false,
      });

      const response = await app.request(
        "/api/v2/search?q=is:sensitive&type=statuses",
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).toContain(sensitivePostId);
      expect(statusIds).not.toContain(normalPostId);
      expect(json.statuses.length).toBeGreaterThanOrEqual(1);
    });

    it("filters by language: operator", async () => {
      expect.assertions(4);

      const koreanPostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Korean post</p>",
        language: "ko",
      });

      const englishPostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>English post</p>",
        language: "en",
      });

      const response = await app.request(
        "/api/v2/search?q=language:ko&type=statuses",
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).toContain(koreanPostId);
      expect(statusIds).not.toContain(englishPostId);
      expect(json.statuses.length).toBeGreaterThanOrEqual(1);
    });

    it("filters by from: operator", async () => {
      expect.assertions(4);

      // Create another account
      const otherId = await createOtherAccount("alice");

      const ownerPostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Owner post</p>",
      });

      const alicePostId = await createTestPost(otherId, {
        contentHtml: "<p>Alice post</p>",
      });

      const response = await app.request(
        "/api/v2/search?q=from:alice&type=statuses",
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).toContain(alicePostId);
      expect(statusIds).not.toContain(ownerPostId);
      expect(json.statuses.length).toBeGreaterThanOrEqual(1);
    });

    it("binds from:me to the token's account ID, not a username", async () => {
      const secondAccount = await createAccount({
        username: "alice",
        generateKeyPair: true,
      });
      const secondToken = await getAccessToken(client, secondAccount, [
        "read:search",
      ]);
      const ownerPostId = await createTestPost(account.id);
      const secondPostId = await createTestPost(secondAccount.id);
      const sameUsernameId = await createOtherAccount("hollo");
      const sameUsernamePostId = await createTestPost(sameUsernameId);
      await createTestMedia(ownerPostId);
      await createTestMedia(sameUsernamePostId);

      for (const [query, token, expected] of [
        ["from:me", accessToken, ownerPostId],
        ["from:me", secondToken, secondPostId],
        ["from:me has:media", accessToken, ownerPostId],
      ] as const) {
        const params = new URLSearchParams({ q: query, type: "statuses" });
        const response = await app.request(`/api/v2/search?${params}`, {
          headers: { authorization: bearerAuthorization(token) },
        });
        expect(response.status).toBe(200);
        const json = await response.json();
        expect(json.statuses.map((s: { id: string }) => s.id)).toEqual([
          expected,
        ]);
      }
    });

    it("keeps literal me searches and combines the self filter normally", async () => {
      const remoteId = await createOtherAccount("me");
      const ownerPostId = await createTestPost(account.id);
      const remotePostId = await createTestPost(remoteId);
      await createTestMedia(ownerPostId);

      const cases = [
        { query: "from:me", ids: [ownerPostId] },
        { query: "from:@me", ids: [remotePostId] },
        { query: "from:me@other.test", ids: [remotePostId] },
        { query: "from:@me@other.test", ids: [remotePostId] },
        { query: "-from:me", ids: [remotePostId] },
        { query: "(from:@me OR from:me) has:media", ids: [ownerPostId] },
        { query: "from:me", accountId: remoteId, ids: [] },
      ];
      for (const { query, accountId, ids } of cases) {
        const params = new URLSearchParams({ q: query, type: "statuses" });
        if (accountId != null) params.set("account_id", accountId);
        const response = await app.request(`/api/v2/search?${params}`, {
          headers: { authorization: bearerAuthorization(accessToken) },
        });
        expect(response.status).toBe(200);
        const json = await response.json();
        expect(json.statuses.map((s: { id: string }) => s.id)).toEqual(ids);
      }
    });

    it("supports negation with - prefix", async () => {
      expect.assertions(4);

      const postWithMediaId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>With media</p>",
      });
      await createTestMedia(postWithMediaId);

      const postWithoutMediaId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Without media</p>",
      });

      const response = await app.request(
        "/api/v2/search?q=-has:media&type=statuses",
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).not.toContain(postWithMediaId);
      expect(statusIds).toContain(postWithoutMediaId);
      expect(json.statuses.length).toBeGreaterThanOrEqual(1);
    });

    it("supports OR operator", async () => {
      expect.assertions(5);

      const postWithMediaId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>With media</p>",
      });
      await createTestMedia(postWithMediaId);

      const pollId = await createTestPoll();
      const postWithPollId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>With poll</p>",
        pollId,
      });

      const plainPostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Plain post</p>",
      });

      const response = await app.request(
        `/api/v2/search?q=${encodeURIComponent("has:media OR has:poll")}&type=statuses`,
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).toContain(postWithMediaId);
      expect(statusIds).toContain(postWithPollId);
      expect(statusIds).not.toContain(plainPostId);
      expect(json.statuses.length).toBeGreaterThanOrEqual(2);
    });

    it("supports combined operators", async () => {
      expect.assertions(4);

      const matchingPostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Hello world with media</p>",
        sensitive: false,
      });
      await createTestMedia(matchingPostId);

      const sensitivePostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Hello sensitive</p>",
        sensitive: true,
      });
      await createTestMedia(sensitivePostId);

      const noMediaPostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Hello no media</p>",
        sensitive: false,
      });

      const response = await app.request(
        `/api/v2/search?q=${encodeURIComponent("hello has:media -is:sensitive")}&type=statuses`,
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).toContain(matchingPostId);
      expect(statusIds).not.toContain(sensitivePostId);
      expect(statusIds).not.toContain(noMediaPostId);
    });

    it("supports date range with before: and after:", async () => {
      expect.assertions(5);

      const oldPostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Old post</p>",
        published: new Date("2024-01-01"),
      });

      const midPostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>Mid post</p>",
        published: new Date("2024-06-15"),
      });

      const newPostId = await createTestPost(account.id as Uuid, {
        contentHtml: "<p>New post</p>",
        published: new Date("2024-12-31"),
      });

      const response = await app.request(
        `/api/v2/search?q=${encodeURIComponent("after:2024-06-01 before:2024-07-01")}&type=statuses`,
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).not.toContain(oldPostId);
      expect(statusIds).toContain(midPostId);
      expect(statusIds).not.toContain(newPostId);
      expect(json.statuses.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe("URL search optimization", () => {
    it("finds posts by URL in cache lookup", async () => {
      expect.assertions(2);

      const postId = crypto.randomUUID() as Uuid;
      const postUrl = `https://hollo.test/@user/${postId}`;

      await db.insert(posts).values({
        id: postId,
        iri: `https://hollo.test/posts/${postId}`,
        url: postUrl,
        type: "Note",
        accountId: account.id as Uuid,
        visibility: "public",
        contentHtml: "<p>Test post for URL search</p>",
        content: "Test post for URL search",
        published: new Date(),
      });

      // Search by URL
      const response = await app.request(
        `/api/v2/search?q=${encodeURIComponent(postUrl)}&type=statuses`,
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).toContain(postId);
    });

    it("finds posts by IRI in cache lookup", async () => {
      expect.assertions(2);

      const postId = crypto.randomUUID() as Uuid;
      const postIri = `https://hollo.test/posts/${postId}`;

      await db.insert(posts).values({
        id: postId,
        iri: postIri,
        type: "Note",
        accountId: account.id as Uuid,
        visibility: "public",
        contentHtml: "<p>Test post for IRI search</p>",
        content: "Test post for IRI search",
        published: new Date(),
      });

      // Search by IRI
      const response = await app.request(
        `/api/v2/search?q=${encodeURIComponent(postIri)}&type=statuses`,
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).toContain(postId);
    });

    it("does not perform full-text search for URL queries", async () => {
      expect.assertions(2);

      // Create a post with URL-like content in the body
      const postWithUrl = await createTestPost(account.id as Uuid, {
        contentHtml:
          "<p>Check out https://example.com/@user/12345 for more</p>",
      });

      // Search for a URL that doesn't exist in any post's iri/url fields
      // This should NOT find the post above through content search
      const response = await app.request(
        `/api/v2/search?q=${encodeURIComponent("https://example.com/@user/12345")}&type=statuses`,
        {
          method: "GET",
          headers: {
            authorization: bearerAuthorization(accessToken),
          },
        },
      );

      expect(response.status).toBe(200);
      const json = await response.json();

      // The post should NOT be found because URL search skips full-text search
      const statusIds = json.statuses.map((s: { id: string }) => s.id);
      expect(statusIds).not.toContain(postWithUrl);
    });
  });
});
