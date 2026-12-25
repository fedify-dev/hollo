import type { InboxContext } from "@fedify/fedify";
import { Create, Note, Person, PUBLIC_COLLECTION, Update } from "@fedify/vocab";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { cleanDatabase } from "../../../tests/helpers";
import {
  bearerAuthorization,
  createAccount,
  createOAuthApplication,
  getAccessToken,
  getApplication,
  getClientCredentialToken,
} from "../../../tests/helpers/oauth";
import db from "../../db";
import { federation } from "../../federation";
import { onCreated, onPostUpdated } from "../../federation/inbox";
import app from "../../index";
import {
  accountOwners,
  accounts,
  follows,
  instances,
  media,
  mentions,
  polls,
  posts,
} from "../../schema";
import { uuidv7 } from "../../uuid";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("/api/v1/accounts/verify_credentials", { concurrent: false }, () => {
  let client: Awaited<ReturnType<typeof createOAuthApplication>>;
  let account: Awaited<ReturnType<typeof createAccount>>;
  let application: Awaited<ReturnType<typeof getApplication>>;
  let accessToken: Awaited<ReturnType<typeof getAccessToken>>;

  beforeEach(async () => {
    await cleanDatabase();

    account = await createAccount({ generateKeyPair: true });
    client = await createOAuthApplication({
      scopes: ["write", "read:statuses"],
    });
    application = await getApplication(client);
    accessToken = await getAccessToken(client, account, [
      "write",
      "read:statuses",
    ]);
  });

  it("preserves opt-in Markdown across API, federation, and canonical HTML", async () => {
    vi.stubEnv(
      "MARKDOWN_EXTENSIONS",
      "footnote,deflist,sub,sup,mark,ruby,ins,abbr,tasklist,math",
    );
    const source =
      "Note[^n] H~2~O x^2^ ==bright== ++added++ {漢字:한자} HTML $x^2$\n\nTerm\n: Meaning\n\n- [x] Done\n\n*[HTML]: Hypertext Markup Language\n\n[^n]: Detail";
    const headers = {
      authorization: bearerAuthorization(accessToken),
      "Content-Type": "application/json",
    };
    const createdResponse = await app.request("/api/v1/statuses", {
      method: "POST",
      headers,
      body: JSON.stringify({ status: source }),
    });
    expect(createdResponse.status).toBe(200);
    const created = await createdResponse.json();
    for (const tag of [
      "<sub>",
      "<sup>",
      "<mark>",
      "<ins>",
      "<ruby",
      "<abbr",
      "<dl>",
      "<math",
    ])
      expect(created.content).toContain(tag);
    expect(created.content).toContain("[x] Done");
    expect(created.content).toContain(`id="fn-hollo-${created.id}-1"`);
    expect(created.content).toContain(
      `${created.url}#fn-hollo-${created.id}-1`,
    );
    expect(created.card).toBeNull();
    const stored = await db.query.posts.findFirst({
      where: { id: created.id },
    });
    expect(stored?.contentHtml).toContain("<math");
    const activityResponse = await federation.fetch(
      new Request(created.uri, {
        headers: { Accept: "application/activity+json" },
      }),
      { contextData: undefined },
    );
    expect(activityResponse.status).toBe(200);
    expect(JSON.stringify(await activityResponse.json())).toContain(
      `fn-hollo-${created.id}-1`,
    );
    const page = await app.request(new URL(created.url).pathname);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`id="fn-hollo-${created.id}-1"`);
    const profile = await app.request(`/@${created.account.username}`);
    expect(profile.status).toBe(200);
    expect(await profile.text()).not.toContain(`id="fn-hollo-${created.id}-1"`);
    vi.stubEnv("MARKDOWN_EXTENSIONS", "");
    const unchanged = await app.request(`/api/v1/statuses/${created.id}`);
    expect((await unchanged.json()).content).toBe(created.content);
    const edited = await app.request(`/api/v1/statuses/${created.id}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ status: source }),
    });
    expect(edited.status).toBe(200);
    expect((await edited.json()).content).not.toContain("<math");
    vi.stubEnv("MARKDOWN_EXTENSIONS", "footnote");
    const restored = await app.request(`/api/v1/statuses/${created.id}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ status: "Updated[^n]\n\n[^n]: Detail" }),
    });
    expect((await restored.json()).content).toContain(
      `${created.url}#fn-hollo-${created.id}-1`,
    );
  });

  it("schedules a poll only after its creation commits, even if enqueue fails", async () => {
    const { pollNotifications } = await import("../../federation/federation");
    const enqueue = vi
      .spyOn(pollNotifications, "enqueue")
      .mockImplementation(async (_ctx, pollId) => {
        const committed = await db.query.posts.findFirst({
          where: { pollId: { eq: pollId } },
        });
        expect(committed?.accountId).toBe(account.id);
        throw new Error("queue offline");
      });
    try {
      const response = await app.request("/api/v1/statuses", {
        method: "POST",
        headers: {
          authorization: bearerAuthorization(accessToken),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          status: "Pick one",
          poll: { options: ["A", "B"], expires_in: 60 },
        }),
      });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue.mock.calls[0][1]).toBe(result.poll.id);
      expect(
        await db.query.polls.findFirst({
          where: { id: { eq: result.poll.id } },
        }),
      ).toBeDefined();
    } finally {
      enqueue.mockRestore();
    }
  });

  it("Successfully creates a new status with a valid access token using JSON", async () => {
    expect.assertions(7);

    const body = JSON.stringify({
      status: "Hello world",
      media_ids: [],
    });

    const response = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: body,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");

    const json = await response.json();

    expect(typeof json).toBe("object");
    expect(json.content).toBe("<p>Hello world</p>\n");
    expect(json.account.id).toBe(account.id);
    expect(json.application.name).toBe(application.name);
  });

  it("Successfully creates a new status with a valid access token using FormData", async () => {
    expect.assertions(7);

    const body = new FormData();
    body.append("status", "Hello world");

    const response = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
      },
      body: body,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");

    const json = await response.json();

    expect(typeof json).toBe("object");
    expect(json.content).toBe("<p>Hello world</p>\n");
    expect(json.account.id).toBe(account.id);
    expect(json.application.name).toBe(application.name);
  });

  it("formats a status using the account's default matching language", async () => {
    vi.stubEnv("GUKHANMUN", "ko,ko-*");
    await db
      .update(accountOwners)
      .set({ language: "ko-Kore-KR" })
      .where(eq(accountOwners.id, account.id));

    const response = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ status: "漢字와 來日" }),
    });

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.language).toBe("ko-Kore-KR");
    expect(json.content).toBe(
      "<p><ruby>漢字<rp>(</rp><rt>한자</rt><rp>)</rp></ruby>와 " +
        "<ruby>來日<rp>(</rp><rt>내일</rt><rp>)</rp></ruby></p>\n",
    );
    const post = await db.query.posts.findFirst({ where: { id: json.id } });
    expect(post?.contentHtml).toBe(json.content);
  });

  it("applies post-specific readings to API and federation HTML while preserving the source", async () => {
    vi.stubEnv("GUKHANMUN", "ko");
    vi.stubEnv("GUKHANMUN_DICTS", "stdict");
    vi.stubEnv("MARKDOWN_EXTENSIONS", "ruby");
    const headers = {
      authorization: bearerAuthorization(accessToken),
      "Content-Type": "application/json",
    };
    const source =
      "宮崎駿과 宮崎駿, 漢字와 {漢字:한 글자}, `宮崎駿`\n\n" +
      "~[宮崎駿]: 미야자키 하야오\n【漢字】: 칸지\n【宮崎駿】: 궁기준";
    const response = await app.request("/api/v1/statuses", {
      method: "POST",
      headers,
      body: JSON.stringify({ status: source, language: "ko" }),
    });
    expect(response.status).toBe(200);
    const post = await response.json();
    expect(post.content.match(/<rt>미야자키 하야오<\/rt>/g)).toHaveLength(2);
    expect(post.content).toContain("<rt>칸지</rt>");
    expect(post.content).toContain("<rt>한 글자</rt>");
    expect(post.content).toContain("<code>宮崎駿</code>");
    expect(post.content).not.toContain("~[");
    expect(post.content).not.toContain("【");

    const original = await app.request(`/api/v1/statuses/${post.id}/source`, {
      headers,
    });
    expect(original.status).toBe(200);
    expect((await original.json()).text).toBe(source);

    const activity = await federation.fetch(
      new Request(post.uri, {
        headers: { Accept: "application/activity+json" },
      }),
      { contextData: undefined },
    );
    expect(activity.status).toBe(200);
    expect((await activity.json()).content).toContain(
      "<rt>미야자키 하야오</rt>",
    );

    const replacement = "漢字\n\n【漢字】: 글자";
    for (const [language, expected] of [
      ["ko", "<p><ruby>漢字<rp>(</rp><rt>글자</rt><rp>)</rp></ruby></p>\n"],
      ["en", "<p>漢字</p><p>【漢字】: 글자</p>\n"],
    ]) {
      const updated = await app.request(`/api/v1/statuses/${post.id}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ status: replacement, language }),
      });
      expect(updated.status).toBe(200);
      const { content } = await updated.json();
      expect(content).toBe(expected);
    }
  });

  it("uses North Korean readings for an explicit ko-KP language", async () => {
    vi.stubEnv("GUKHANMUN", "ko,ko-*");
    vi.stubEnv("GUKHANMUN_DICTS", "loanwords,opendict:north-korean,stdict");

    const response = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ status: "來日", language: "ko-KP" }),
    });

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.language).toBe("ko-KP");
    expect(json.content).toBe(
      "<p><ruby>來日<rp>(</rp><rt>래일</rt><rp>)</rp></ruby></p>\n",
    );
  });

  it("Preserves the requested media attachment order", async () => {
    const firstMediumId = uuidv7();
    const secondMediumId = uuidv7();
    await db.insert(media).values([
      {
        id: firstMediumId,
        type: "image/png",
        url: "https://hollo.test/media/first.png",
        width: 100,
        height: 100,
        thumbnailType: "image/png",
        thumbnailUrl: "https://hollo.test/media/first.png",
        thumbnailWidth: 100,
        thumbnailHeight: 100,
      },
      {
        id: secondMediumId,
        type: "image/png",
        url: "https://hollo.test/media/second.png",
        width: 100,
        height: 100,
        thumbnailType: "image/png",
        thumbnailUrl: "https://hollo.test/media/second.png",
        thumbnailWidth: 100,
        thumbnailHeight: 100,
      },
    ]);

    const response = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        status: "Hello world",
        media_ids: [secondMediumId, firstMediumId],
      }),
    });

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.media_attachments.map(({ id }: { id: string }) => id)).toEqual([
      secondMediumId,
      firstMediumId,
    ]);
  });

  it("Rejects duplicate media attachments when creating a status", async () => {
    const mediumId = uuidv7();
    await db.insert(media).values({
      id: mediumId,
      type: "image/png",
      url: "https://hollo.test/media/duplicate.png",
      width: 100,
      height: 100,
      thumbnailType: "image/png",
      thumbnailUrl: "https://hollo.test/media/duplicate.png",
      thumbnailWidth: 100,
      thumbnailHeight: 100,
    });

    const response = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        status: "Hello world",
        media_ids: [mediumId, mediumId],
      }),
    });

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({
      error: "Media not found",
    });
  });

  it("Rejects media already attached to another status on create", async () => {
    const existingPostId = uuidv7();
    const mediumId = uuidv7();
    await db.insert(posts).values({
      id: existingPostId,
      iri: `https://hollo.test/@hollo/${existingPostId}`,
      type: "Note",
      accountId: account.id,
      visibility: "public",
      content: "Existing status",
      contentHtml: "<p>Existing status</p>",
      published: new Date(),
    });
    await db.insert(media).values({
      id: mediumId,
      postId: existingPostId,
      type: "image/png",
      url: "https://hollo.test/media/attached.png",
      width: 100,
      height: 100,
      thumbnailType: "image/png",
      thumbnailUrl: "https://hollo.test/media/attached.png",
      thumbnailWidth: 100,
      thumbnailHeight: 100,
    });

    const response = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        status: "New status",
        media_ids: [mediumId],
      }),
    });

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({
      error: "Media not found",
    });
    await expect(db.query.posts.findMany()).resolves.toHaveLength(1);
  });

  it("preserves the canonical reply parent IRI through rename and deletion", async () => {
    const parentId = uuidv7();
    const parentIri = `https://hollo.test/@hollo/${parentId}`;
    await db.insert(posts).values({
      id: parentId,
      iri: parentIri,
      type: "Note",
      accountId: account.id,
      visibility: "public",
      published: new Date(),
    });

    const response = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ status: "A reply", in_reply_to_id: parentId }),
    });

    expect(response.status).toBe(200);
    const reply = await response.json();
    expect(reply.in_reply_to_id).toBe(parentId);
    expect(
      await db.query.posts.findFirst({ where: { id: { eq: reply.id } } }),
    ).toMatchObject({ replyTargetId: parentId, inReplyToIri: parentIri });

    const invalidId = uuidv7();
    const invalidPost = {
      id: invalidId,
      iri: `https://hollo.test/@hollo/${invalidId}`,
      type: "Note" as const,
      accountId: account.id,
      visibility: "public" as const,
    };
    await expect(
      db.insert(posts).values({
        ...invalidPost,
        replyTargetId: parentId,
      }),
    ).rejects.toMatchObject({
      cause: { code: "23514", constraint_name: "posts_reply_target_iri_check" },
    });
    await expect(
      db.insert(posts).values({
        ...invalidPost,
        sharingId: parentId,
        inReplyToIri: parentIri,
      }),
    ).rejects.toMatchObject({
      cause: {
        code: "23514",
        constraint_name: "posts_share_reply_target_check",
      },
    });
    await expect(
      db.insert(posts).values({
        ...invalidPost,
        replyTargetId: parentId,
        inReplyToIri: `${parentIri}/mismatched`,
      }),
    ).rejects.toMatchObject({
      cause: { code: "23503", constraint_name: "posts_reply_target_pair_fk" },
    });

    const renamedParentIri = `${parentIri}/renamed`;
    await db
      .update(posts)
      .set({ iri: renamedParentIri })
      .where(eq(posts.id, parentId));
    expect(
      await db.query.posts.findFirst({ where: { id: { eq: reply.id } } }),
    ).toMatchObject({
      replyTargetId: parentId,
      inReplyToIri: renamedParentIri,
    });

    await db.delete(posts).where(eq(posts.id, parentId));
    expect(
      await db.query.posts.findFirst({ where: { id: { eq: reply.id } } }),
    ).toMatchObject({ replyTargetId: null, inReplyToIri: renamedParentIri });
  });

  it("Can update a status using JSON", async () => {
    const body = JSON.stringify({
      status: "Hello world",
    });

    const createResponse = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: body,
    });

    expect(createResponse.status).toBe(200);
    expect(createResponse.headers.get("content-type")).toBe("application/json");

    const createJson = await createResponse.json();
    const id = createJson.id;

    expect(id).not.toBeNull();

    const updateBody = JSON.stringify({
      status: "Test Update",
    });
    const updateResponse = await app.request(`/api/v1/statuses/${id}`, {
      method: "PUT",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: updateBody,
    });

    expect(updateResponse.status).toBe(200);
    expect(updateResponse.headers.get("content-type")).toBe("application/json");
    expect(updateResponse.headers.get("access-control-allow-origin")).toBe("*");

    const updateJson = await updateResponse.json();

    expect(typeof updateJson).toBe("object");
    expect(updateJson.content).toBe("<p>Test Update</p>\n");
  });

  it("formats an updated status when its language matches", async () => {
    vi.stubEnv("GUKHANMUN", "ko,ko-*");
    const createResponse = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ status: "Unformatted", language: "en" }),
    });
    expect(createResponse.status).toBe(200);
    const created = await createResponse.json();

    const response = await app.request(`/api/v1/statuses/${created.id}`, {
      method: "PUT",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ status: "漢字", language: "ko-KR" }),
    });

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.language).toBe("ko-KR");
    expect(json.content).toBe(
      "<p><ruby>漢字<rp>(</rp><rt>한자</rt><rp>)</rp></ruby></p>\n",
    );
    const post = await db.query.posts.findFirst({ where: { id: created.id } });
    expect(post?.contentHtml).toBe(json.content);
  });

  it("Returns 404 when a status disappears during an update", async () => {
    const postId = uuidv7();
    await db.insert(posts).values({
      id: postId,
      iri: `https://hollo.test/@hollo/${postId}`,
      type: "Note",
      accountId: account.id,
      visibility: "public",
      content: "Hello world",
      contentHtml: "<p>Hello world</p>",
      published: new Date(),
    });

    const originalFindFirst = db.query.posts.findFirst.bind(db.query.posts);
    const findFirstSpy = vi.spyOn(db.query.posts, "findFirst");
    // Drizzle's query builder is awaitable, but the mock returns an equivalent
    // Promise so the deletion can be injected after the preflight read.
    // @ts-expect-error The runtime return value remains await-compatible.
    findFirstSpy.mockImplementation(async (...args) => {
      const post = await originalFindFirst(...args);
      if (post?.id === postId)
        await db.delete(posts).where(eq(posts.id, postId));
      return post;
    });

    let response: Response;
    try {
      response = await app.request(`/api/v1/statuses/${postId}`, {
        method: "PUT",
        headers: {
          authorization: bearerAuthorization(accessToken),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: "Edited status" }),
      });
    } finally {
      findFirstSpy.mockRestore();
    }

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: "Record not found",
    });
  });

  it("Can update a status using FormData", async () => {
    const body = JSON.stringify({
      status: "Hello world",
      media_ids: [],
    });

    const createResponse = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: body,
    });

    expect(createResponse.status).toBe(200);
    expect(createResponse.headers.get("content-type")).toBe("application/json");

    const createJson = await createResponse.json();
    const id = createJson.id;

    expect(id).not.toBeNull();

    const updateBody = new FormData();
    updateBody.append("status", "Test Update");
    const updateResponse = await app.request(`/api/v1/statuses/${id}`, {
      method: "PUT",
      headers: {
        authorization: bearerAuthorization(accessToken),
      },
      body: updateBody,
    });

    expect(updateResponse.status).toBe(200);
    expect(updateResponse.headers.get("content-type")).toBe("application/json");
    expect(updateResponse.headers.get("access-control-allow-origin")).toBe("*");

    const updateJson = await updateResponse.json();

    expect(typeof updateJson).toBe("object");
    expect(updateJson.content).toBe("<p>Test Update</p>\n");
  });

  it("Can update media descriptions when updating a status", async () => {
    expect.assertions(5);

    const postId = uuidv7();
    const mediumId = uuidv7();
    await db.insert(posts).values({
      id: postId,
      iri: `https://hollo.test/@hollo/${postId}`,
      type: "Note",
      accountId: account.id,
      visibility: "public",
      content: "Hello world",
      contentHtml: "<p>Hello world</p>",
      published: new Date(),
    });
    await db.insert(media).values({
      id: mediumId,
      postId,
      type: "image/png",
      url: "https://hollo.test/media/original.png",
      width: 100,
      height: 100,
      description: "Old alt text",
      thumbnailType: "image/png",
      thumbnailUrl: "https://hollo.test/media/thumbnail.png",
      thumbnailWidth: 100,
      thumbnailHeight: 100,
    });

    const response = await app.request(`/api/v1/statuses/${postId}`, {
      method: "PUT",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        status: "Edited status",
        media_attributes: [{ id: mediumId, description: "New alt text" }],
      }),
    });

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.content).toBe("<p>Edited status</p>\n");
    expect(json.media_attachments[0].description).toBe("New alt text");

    const medium = await db.query.media.findFirst({
      where: { id: { eq: mediumId } },
    });
    expect(medium).not.toBeNull();
    expect(medium?.description).toBe("New alt text");
  });

  it("Can reorder media attachments when updating a status", async () => {
    const postId = uuidv7();
    const firstMediumId = uuidv7();
    const secondMediumId = uuidv7();
    await db.insert(posts).values({
      id: postId,
      iri: `https://hollo.test/@hollo/${postId}`,
      type: "Note",
      accountId: account.id,
      visibility: "public",
      content: "Hello world",
      contentHtml: "<p>Hello world</p>",
      published: new Date(),
    });
    await db.insert(media).values([
      {
        id: firstMediumId,
        postId,
        type: "image/png",
        url: "https://hollo.test/media/first.png",
        width: 100,
        height: 100,
        thumbnailType: "image/png",
        thumbnailUrl: "https://hollo.test/media/first.png",
        thumbnailWidth: 100,
        thumbnailHeight: 100,
      },
      {
        id: secondMediumId,
        postId,
        type: "image/png",
        url: "https://hollo.test/media/second.png",
        width: 100,
        height: 100,
        thumbnailType: "image/png",
        thumbnailUrl: "https://hollo.test/media/second.png",
        thumbnailWidth: 100,
        thumbnailHeight: 100,
      },
    ]);

    const response = await app.request(`/api/v1/statuses/${postId}`, {
      method: "PUT",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        status: "Edited status",
        media_ids: [secondMediumId, firstMediumId],
      }),
    });

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.media_attachments.map(({ id }: { id: string }) => id)).toEqual([
      secondMediumId,
      firstMediumId,
    ]);
  });

  it("Can attach new media and update its description in one request", async () => {
    const postId = uuidv7();
    const mediumId = uuidv7();
    await db.insert(posts).values({
      id: postId,
      iri: `https://hollo.test/@hollo/${postId}`,
      type: "Note",
      accountId: account.id,
      visibility: "public",
      content: "Hello world",
      contentHtml: "<p>Hello world</p>",
      published: new Date(),
    });
    await db.insert(media).values({
      id: mediumId,
      type: "image/png",
      url: "https://hollo.test/media/new.png",
      width: 100,
      height: 100,
      thumbnailType: "image/png",
      thumbnailUrl: "https://hollo.test/media/new.png",
      thumbnailWidth: 100,
      thumbnailHeight: 100,
    });

    const response = await app.request(`/api/v1/statuses/${postId}`, {
      method: "PUT",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        status: "Edited status",
        media_ids: [mediumId],
        media_attributes: [{ id: mediumId, description: "New alt text" }],
      }),
    });

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.media_attachments).toMatchObject([
      { id: mediumId, description: "New alt text" },
    ]);
    const medium = await db.query.media.findFirst({
      where: { id: { eq: mediumId } },
    });
    expect(medium).toMatchObject({ postId, description: "New alt text" });
  });

  it("Rejects a media attachment lost to a concurrent status edit", async () => {
    const firstPostId = uuidv7();
    const secondPostId = uuidv7();
    const mediumId = uuidv7();
    await db.insert(posts).values([
      {
        id: firstPostId,
        iri: `https://hollo.test/@hollo/${firstPostId}`,
        type: "Note",
        accountId: account.id,
        visibility: "public",
        content: "First post",
        contentHtml: "<p>First post</p>",
        published: new Date(),
      },
      {
        id: secondPostId,
        iri: `https://hollo.test/@hollo/${secondPostId}`,
        type: "Note",
        accountId: account.id,
        visibility: "public",
        content: "Second post",
        contentHtml: "<p>Second post</p>",
        published: new Date(),
      },
    ]);
    await db.insert(media).values({
      id: mediumId,
      type: "image/png",
      url: "https://hollo.test/media/concurrent.png",
      width: 100,
      height: 100,
      thumbnailType: "image/png",
      thumbnailUrl: "https://hollo.test/media/concurrent.png",
      thumbnailWidth: 100,
      thumbnailHeight: 100,
    });

    const originalFindFirst = db.query.media.findFirst.bind(db.query.media);
    let validatedRequests = 0;
    let releaseValidations!: () => void;
    const bothValidated = new Promise<void>((resolve) => {
      releaseValidations = resolve;
    });
    const findFirstSpy = vi.spyOn(db.query.media, "findFirst");
    // Drizzle's query builder is awaitable, but the mock returns an equivalent
    // Promise so both preflight reads can be synchronized deterministically.
    // @ts-expect-error The runtime return value remains await-compatible.
    findFirstSpy.mockImplementation(async (...args) => {
      const medium = await originalFindFirst(...args);
      validatedRequests++;
      if (validatedRequests === 2) releaseValidations();
      await bothValidated;
      return medium;
    });

    let responses: Response[];
    try {
      responses = await Promise.all(
        [firstPostId, secondPostId].map((postId) =>
          app.request(`/api/v1/statuses/${postId}`, {
            method: "PUT",
            headers: {
              authorization: bearerAuthorization(accessToken),
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              status: "Edited status",
              media_ids: [mediumId],
            }),
          }),
        ),
      );
    } finally {
      findFirstSpy.mockRestore();
    }

    expect(responses.map((response) => response.status).toSorted()).toEqual([
      200, 422,
    ]);
    const medium = await db.query.media.findFirst({
      where: { id: { eq: mediumId } },
    });
    expect([firstPostId, secondPostId]).toContain(medium?.postId);
  });

  it("Can update media descriptions from form data when updating a status", async () => {
    expect.assertions(4);

    const postId = uuidv7();
    const mediumId = uuidv7();
    await db.insert(posts).values({
      id: postId,
      iri: `https://hollo.test/@hollo/${postId}`,
      type: "Note",
      accountId: account.id,
      visibility: "public",
      content: "Hello world",
      contentHtml: "<p>Hello world</p>",
      published: new Date(),
    });
    await db.insert(media).values({
      id: mediumId,
      postId,
      type: "image/png",
      url: "https://hollo.test/media/original.png",
      width: 100,
      height: 100,
      description: "Old alt text",
      thumbnailType: "image/png",
      thumbnailUrl: "https://hollo.test/media/thumbnail.png",
      thumbnailWidth: 100,
      thumbnailHeight: 100,
    });

    const body = new FormData();
    body.append("status", "Edited status");
    body.append("media_attributes[0][id]", mediumId);
    body.append("media_attributes[0][description]", "New alt text");

    const response = await app.request(`/api/v1/statuses/${postId}`, {
      method: "PUT",
      headers: {
        authorization: bearerAuthorization(accessToken),
      },
      body,
    });

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.media_attachments[0].description).toBe("New alt text");

    const medium = await db.query.media.findFirst({
      where: { id: { eq: mediumId } },
    });
    expect(medium).not.toBeNull();
    expect(medium?.description).toBe("New alt text");
  });

  it("Can update media descriptions from sparse form data indexes", async () => {
    expect.assertions(4);

    const postId = uuidv7();
    const mediumId = uuidv7();
    await db.insert(posts).values({
      id: postId,
      iri: `https://hollo.test/@hollo/${postId}`,
      type: "Note",
      accountId: account.id,
      visibility: "public",
      content: "Hello world",
      contentHtml: "<p>Hello world</p>",
      published: new Date(),
    });
    await db.insert(media).values({
      id: mediumId,
      postId,
      type: "image/png",
      url: "https://hollo.test/media/original.png",
      width: 100,
      height: 100,
      description: "Old alt text",
      thumbnailType: "image/png",
      thumbnailUrl: "https://hollo.test/media/thumbnail.png",
      thumbnailWidth: 100,
      thumbnailHeight: 100,
    });

    const body = new FormData();
    body.append("status", "Edited status");
    body.append("media_attributes[1000000000][id]", mediumId);
    body.append("media_attributes[1000000000][description]", "New alt text");

    const response = await app.request(`/api/v1/statuses/${postId}`, {
      method: "PUT",
      headers: {
        authorization: bearerAuthorization(accessToken),
      },
      body,
    });

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.media_attachments[0].description).toBe("New alt text");

    const medium = await db.query.media.findFirst({
      where: { id: { eq: mediumId } },
    });
    expect(medium).not.toBeNull();
    expect(medium?.description).toBe("New alt text");
  });

  it("Issue 177: successfully creates a status with null values, setting appropriate defaults", async () => {
    const body = JSON.stringify({
      language: null,
      status: "Awoo!",
      in_reply_to_id: null,
      sensitive: false,
      spoiler_text: null,
      media_ids: null,
      visibility: null,
      poll: null,
    });

    const response = await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(accessToken),
        "Content-Type": "application/json",
      },
      body: body,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");

    const json = await response.json();
    expect(typeof json).toBe("object");

    // Basic creation success
    expect(json.content).toBe("<p>Awoo!</p>\n");
    expect(json.account.id).toBe(account.id);

    // Verify null values are replaced with appropriate defaults
    expect(json.visibility).not.toBeNull();
    expect(json.visibility).toBe("public");
    expect(json.spoiler_text).toBe("");
    expect(json.media_attachments).toEqual([]);
    expect(json.sensitive).toBe(false);
    expect(json.language).not.toBeNull();
    expect(json.poll).toBeNull(); // This one stays null as expected
  });
});

describe("/api/v1/statuses quotes", { concurrent: false }, () => {
  const queueController = new AbortController();
  let queue: Promise<void>;
  beforeAll(() => {
    // Server startup now owns queue consumption; requests only enqueue.
    queue = federation.startQueue(undefined, {
      signal: queueController.signal,
    });
  });
  afterAll(async () => {
    queueController.abort();
    await queue;
  });
  let author: Awaited<ReturnType<typeof createAccount>>;
  let quoter: Awaited<ReturnType<typeof createAccount>>;
  let client: Awaited<ReturnType<typeof createOAuthApplication>>;
  let authorToken: Awaited<ReturnType<typeof getAccessToken>>;
  let quoterToken: Awaited<ReturnType<typeof getAccessToken>>;

  beforeEach(async () => {
    await cleanDatabase();

    author = await createAccount({
      generateKeyPair: true,
      username: "quote-author",
    });
    quoter = await createAccount({
      generateKeyPair: true,
      username: "quote-quoter",
    });
    client = await createOAuthApplication({
      scopes: ["read:statuses", "write:statuses"],
    });
    authorToken = await getAccessToken(client, author, [
      "read:statuses",
      "write:statuses",
    ]);
    quoterToken = await getAccessToken(client, quoter, [
      "read:statuses",
      "write:statuses",
    ]);
  });

  async function createStatus(
    token: typeof authorToken,
    body: Record<string, unknown>,
  ) {
    return await app.request("/api/v1/statuses", {
      method: "POST",
      headers: {
        authorization: bearerAuthorization(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  it("exposes an impolite quote and preserves API revocation through a remote Update", async () => {
    const targetResponse = await createStatus(authorToken, {
      status: "Quote this",
      quote_approval_policy: "public",
    });
    const target = await targetResponse.json();
    const remoteId = uuidv7();
    const remoteIri = "https://remote.test/users/impolite-quoter";
    const quoteIri = "https://remote.test/notes/impolite";
    await db
      .insert(instances)
      .values({ host: "remote.test" })
      .onConflictDoNothing();
    await db.insert(accounts).values({
      id: remoteId,
      iri: remoteIri,
      instanceHost: "remote.test",
      type: "Person",
      name: "Impolite quoter",
      handle: "@impolite-quoter@remote.test",
      bioHtml: "",
      protected: false,
      inboxUrl: `${remoteIri}/inbox`,
      published: new Date(),
    });
    function note() {
      return new Note({
        id: new URL(quoteIri),
        attribution: new Person({
          id: new URL(remoteIri),
          preferredUsername: "impolite-quoter",
          inbox: new URL(`${remoteIri}/inbox`),
        }),
        quoteUrl: new URL(target.uri),
        to: PUBLIC_COLLECTION,
        content: "<p>Remote quote</p>",
      });
    }
    const ctx = federation.createContext(
      new URL("https://hollo.test"),
      undefined,
    ) as InboxContext<void>;
    await onCreated(
      ctx,
      new Create({ actor: new URL(remoteIri), object: note() }),
    );
    const quote = await db.query.posts.findFirst({
      where: { iri: { eq: quoteIri } },
    });
    const quoteResponse = await app.request(`/api/v1/statuses/${quote!.id}`, {
      headers: { authorization: bearerAuthorization(authorToken) },
    });
    expect(quoteResponse.status).toBe(200);
    expect((await quoteResponse.json()).quote).toMatchObject({
      state: "accepted",
      quoted_status: { id: target.id },
    });
    const counted = await app.request(`/api/v1/statuses/${target.id}`);
    expect((await counted.json()).quotes_count).toBe(1);
    expect(
      await db.query.notifications.findMany({
        where: { type: { eq: "quote" }, targetPostId: { eq: quote!.id } },
      }),
    ).toHaveLength(1);
    const authorizationRequest = () =>
      new Request(quote!.quoteAuthorizationIri!, {
        headers: { Accept: "application/activity+json" },
      });
    expect(
      (
        await federation.fetch(authorizationRequest(), {
          contextData: undefined,
        })
      ).status,
    ).toBe(200);

    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 202 }));
    try {
      const revoked = await app.request(
        `/api/v1/statuses/${target.id}/quotes/${quote!.id}/revoke`,
        {
          method: "POST",
          headers: { authorization: bearerAuthorization(authorToken) },
        },
      );
      expect(revoked.status).toBe(200);
      expect((await revoked.json()).quote.state).toBe("revoked");
      await onPostUpdated(
        ctx,
        new Update({ actor: new URL(remoteIri), object: note() }),
      );
      const edited = await app.request(`/api/v1/statuses/${quote!.id}`);
      expect((await edited.json()).quote).toMatchObject({
        state: "revoked",
        quoted_status: null,
      });
      const countedAgain = await app.request(`/api/v1/statuses/${target.id}`);
      expect((await countedAgain.json()).quotes_count).toBe(0);
      expect(
        (
          await federation.fetch(authorizationRequest(), {
            contextData: undefined,
          })
        ).status,
      ).toBe(404);
    } finally {
      fetch.mockRestore();
    }
  });

  it("allows same-instance quotes regardless of quote policy and emits an authorization IRI", async () => {
    expect.assertions(7);

    const quotedResponse = await createStatus(authorToken, {
      status: "Please do not quote",
      quote_approval_policy: "nobody",
    });
    expect(quotedResponse.status).toBe(200);
    const quoted = await quotedResponse.json();
    expect(quoted.quote_approval.automatic).toEqual([]);

    const localQuoteResponse = await createStatus(quoterToken, {
      status: "Same-instance accounts can always quote each other",
      quoted_status_id: quoted.id,
    });
    expect(localQuoteResponse.status).toBe(200);
    const localQuote = await localQuoteResponse.json();
    expect(localQuote.quote.state).toBe("accepted");

    const storedLocalQuote = await db.query.posts.findFirst({
      where: { id: { eq: localQuote.id } },
    });
    expect(storedLocalQuote?.quoteAuthorizationIri).toBe(
      `${quoted.uri}/quote_authorizations/${localQuote.id}`,
    );

    const selfQuoteResponse = await createStatus(authorToken, {
      status: "Self quotes are allowed",
      quoted_status_id: quoted.id,
    });
    expect(selfQuoteResponse.status).toBe(200);
    const selfQuote = await selfQuoteResponse.json();
    expect(selfQuote.quote.state).toBe("accepted");
  });

  it("denies quotes of remote targets when the remote policy is nobody", async () => {
    expect.assertions(1);

    const remoteAuthorId = uuidv7();
    const remotePostId = uuidv7();
    const remotePostIri = `https://remote.test/@remote-author/${remotePostId}`;
    await db.insert(instances).values({ host: "remote.test" });
    await db.insert(accounts).values({
      id: remoteAuthorId,
      iri: "https://remote.test/@remote-author",
      type: "Person",
      name: "Remote Author",
      handle: "@remote-author@remote.test",
      bioHtml: "",
      protected: false,
      inboxUrl: "https://remote.test/@remote-author/inbox",
      sharedInboxUrl: "https://remote.test/inbox",
      instanceHost: "remote.test",
    });
    await db.insert(posts).values({
      id: remotePostId,
      iri: remotePostIri,
      type: "Note",
      accountId: remoteAuthorId,
      visibility: "public",
      quoteApprovalPolicy: "nobody",
      content: "Please do not quote",
      contentHtml: "<p>Please do not quote</p>\n",
      url: remotePostIri,
      published: new Date(),
    });

    const deniedResponse = await createStatus(quoterToken, {
      status: "I should not be able to quote this remote post",
      quoted_status_id: remotePostId,
    });
    expect(deniedResponse.status).toBe(422);
  });

  it("edits quote policy through the interaction policy endpoint", async () => {
    expect.assertions(5);

    const createResponse = await createStatus(authorToken, {
      status: "Followers can quote this later",
      quote_approval_policy: "public",
    });
    expect(createResponse.status).toBe(200);
    const created = await createResponse.json();
    expect(created.quote_approval.automatic).toEqual(["public"]);

    const updateResponse = await app.request(
      `/api/v1/statuses/${created.id}/interaction_policy`,
      {
        method: "PUT",
        headers: {
          authorization: bearerAuthorization(authorToken),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ quote_approval_policy: "followers" }),
      },
    );
    expect(updateResponse.status).toBe(200);
    const updated = await updateResponse.json();
    expect(updated.quote_approval.automatic).toEqual(["followers"]);
    expect(updated.quote_approval.manual).toEqual([]);
  });

  it("does not fan out direct interaction policy updates to followers", async () => {
    expect.assertions(3);

    const mentionedAccountId = uuidv7();
    const followerAccountId = uuidv7();
    const directPostId = uuidv7();
    const directPostIri = `https://hollo.test/@quote-author/${directPostId}`;

    await db.insert(instances).values({ host: "remote.test" });
    await db.insert(accounts).values([
      {
        id: mentionedAccountId,
        iri: "https://remote.test/@mentioned",
        type: "Person",
        name: "Mentioned",
        handle: "@mentioned@remote.test",
        bioHtml: "",
        protected: false,
        inboxUrl: "https://remote.test/@mentioned/inbox",
        sharedInboxUrl: "https://remote.test/inbox",
        instanceHost: "remote.test",
      },
      {
        id: followerAccountId,
        iri: "https://remote.test/@follower",
        type: "Person",
        name: "Follower",
        handle: "@follower@remote.test",
        bioHtml: "",
        protected: false,
        inboxUrl: "https://remote.test/@follower/inbox",
        sharedInboxUrl: "https://remote.test/followers-inbox",
        instanceHost: "remote.test",
      },
    ]);
    await db.insert(follows).values({
      iri: `https://remote.test/@follower#follows/${crypto.randomUUID()}`,
      followingId: author.id,
      followerId: followerAccountId,
      approved: new Date(),
    });
    await db.insert(posts).values({
      id: directPostId,
      iri: directPostIri,
      type: "Note",
      accountId: author.id,
      visibility: "direct",
      quoteApprovalPolicy: "public",
      content: "@mentioned@remote.test Private quote policy update",
      contentHtml:
        "<p>@mentioned@remote.test Private quote policy update</p>\n",
      url: directPostIri,
      published: new Date(),
    });
    await db.insert(mentions).values({
      postId: directPostId,
      accountId: mentionedAccountId,
    });

    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 202 }));
    try {
      const response = await app.request(
        `/api/v1/statuses/${directPostId}/interaction_policy`,
        {
          method: "PUT",
          headers: {
            authorization: bearerAuthorization(authorToken),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ quote_approval_policy: "nobody" }),
        },
      );
      expect(response.status).toBe(200);

      await vi.waitFor(() => {
        if (
          !fetch.mock.calls.some(([input]) => {
            const url = input instanceof Request ? input.url : input.toString();
            return url === "https://remote.test/@mentioned/inbox";
          })
        ) {
          throw new Error("Direct update was not sent to the mentioned actor");
        }
      });
      expect(
        fetch.mock.calls.some(([input]) => {
          const url = input instanceof Request ? input.url : input.toString();
          return url === "https://remote.test/followers-inbox";
        }),
      ).toBe(false);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      fetch.mockRestore();
    }
  });

  it("reports quote approval as automatic for approved followers", async () => {
    expect.assertions(4);

    const quotedResponse = await createStatus(authorToken, {
      status: "Followers can quote this",
      quote_approval_policy: "followers",
    });
    expect(quotedResponse.status).toBe(200);
    const quoted = await quotedResponse.json();

    await db.insert(follows).values({
      iri: `https://hollo.test/follows/${crypto.randomUUID()}`,
      followingId: author.id,
      followerId: quoter.id,
      approved: new Date(),
    });

    const response = await app.request(`/api/v1/statuses/${quoted.id}`, {
      headers: {
        authorization: bearerAuthorization(quoterToken),
      },
    });
    expect(response.status).toBe(200);
    const status = await response.json();
    expect(status.quote_approval.automatic).toEqual(["followers"]);
    expect(status.quote_approval.current_user).toBe("automatic");
  });

  it("treats private quote approval as nobody for followers", async () => {
    expect.assertions(4);

    await db.insert(follows).values({
      iri: `https://hollo.test/follows/${crypto.randomUUID()}`,
      followingId: author.id,
      followerId: quoter.id,
      approved: new Date(),
    });

    const quotedResponse = await createStatus(authorToken, {
      status: "Approved followers cannot quote this private status",
      visibility: "private",
      quote_approval_policy: "followers",
    });
    expect(quotedResponse.status).toBe(200);
    const quoted = await quotedResponse.json();

    const response = await app.request(`/api/v1/statuses/${quoted.id}`, {
      headers: {
        authorization: bearerAuthorization(quoterToken),
      },
    });
    expect(response.status).toBe(200);
    const status = await response.json();
    expect(status.quote_approval.automatic).toEqual([]);
    expect(status.quote_approval.current_user).toBe("denied");
  });

  it("denies followers quoting private statuses", async () => {
    expect.assertions(4);

    await db.insert(follows).values({
      iri: `https://hollo.test/follows/${crypto.randomUUID()}`,
      followingId: author.id,
      followerId: quoter.id,
      approved: new Date(),
    });

    const quotedResponse = await createStatus(authorToken, {
      status: "Followers cannot quote this private status",
      visibility: "private",
    });
    expect(quotedResponse.status).toBe(200);
    const quoted = await quotedResponse.json();

    const quoteResponse = await createStatus(quoterToken, {
      status: "Quoting this private status",
      quoted_status_id: quoted.id,
      visibility: "public",
    });
    expect(quoteResponse.status).toBe(422);

    const selfQuoteResponse = await createStatus(authorToken, {
      status: "Self quoting this private status",
      quoted_status_id: quoted.id,
      visibility: "private",
    });
    expect(selfQuoteResponse.status).toBe(200);
    const selfQuote = await selfQuoteResponse.json();
    expect(selfQuote.quote.state).toBe("accepted");
  });

  it("allows direct self-quotes without self-mentions", async () => {
    expect.assertions(3);

    const quotedResponse = await createStatus(authorToken, {
      status: "Self-quotable post",
    });
    expect(quotedResponse.status).toBe(200);
    const quoted = await quotedResponse.json();

    const selfQuoteResponse = await createStatus(authorToken, {
      status: "Direct self-quote",
      quoted_status_id: quoted.id,
      visibility: "direct",
    });
    expect(selfQuoteResponse.status).toBe(200);
    const selfQuote = await selfQuoteResponse.json();
    expect(selfQuote.quote.state).toBe("accepted");
  });

  it("accepts quotes of remote posts without FEP-044f policy", async () => {
    expect.assertions(3);

    const remoteAccountId = uuidv7();
    const quotedPostId = uuidv7();
    const quotedPostIri = `https://remote.test/@legacy/${quotedPostId}`;

    await db.insert(instances).values({ host: "remote.test" });
    await db.insert(accounts).values({
      id: remoteAccountId,
      iri: "https://remote.test/@legacy",
      type: "Person",
      name: "Legacy remote author",
      handle: "@legacy@remote.test",
      bioHtml: "",
      protected: false,
      inboxUrl: "https://remote.test/@legacy/inbox",
      sharedInboxUrl: "https://remote.test/inbox",
      instanceHost: "remote.test",
    });
    await db.insert(posts).values({
      id: quotedPostId,
      iri: quotedPostIri,
      type: "Note",
      accountId: remoteAccountId,
      visibility: "public",
      quoteApprovalPolicy: null,
      content: "Legacy remote quoted post",
      contentHtml: "<p>Legacy remote quoted post</p>\n",
      url: quotedPostIri,
      published: new Date(),
    });

    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 202 }));
    try {
      const quoteResponse = await createStatus(quoterToken, {
        status: "Quoting a legacy remote post",
        quoted_status_id: quotedPostId,
      });
      expect(quoteResponse.status).toBe(200);
      const quote = await quoteResponse.json();
      expect(quote.quote.state).toBe("accepted");
      const activities = await Promise.all(
        fetch.mock.calls.map(async ([input]) => {
          const request = input instanceof Request ? input : null;
          return request == null ? null : await request.clone().json();
        }),
      );
      expect(
        activities.some((activity) => activity?.type === "QuoteRequest"),
      ).toBe(false);
    } finally {
      fetch.mockRestore();
    }
  });

  it("requests authorization for cached remote public quote policies", async () => {
    const remoteAccountId = uuidv7();
    const quotedPostId = uuidv7();
    const quotedPostIri = `https://remote.test/@fep-author/${quotedPostId}`;

    await db.insert(instances).values({ host: "remote.test" });
    await db.insert(accounts).values({
      id: remoteAccountId,
      iri: "https://remote.test/@fep-author",
      type: "Person",
      name: "FEP-044f remote author",
      handle: "@fep-author@remote.test",
      bioHtml: "",
      protected: false,
      inboxUrl: "https://remote.test/@fep-author/inbox",
      followersUrl: "https://remote.test/@fep-author/followers",
      sharedInboxUrl: "https://remote.test/inbox",
      instanceHost: "remote.test",
    });
    await db.insert(follows).values({
      iri: `https://remote.test/follows/${crypto.randomUUID()}`,
      followingId: quoter.id,
      followerId: remoteAccountId,
      approved: new Date(),
    });
    await db.insert(posts).values({
      id: quotedPostId,
      iri: quotedPostIri,
      type: "Note",
      accountId: remoteAccountId,
      visibility: "public",
      quoteApprovalPolicy: "public",
      content: "FEP-044f public remote post",
      contentHtml: "<p>FEP-044f public remote post</p>\n",
      url: quotedPostIri,
      published: new Date(),
    });

    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 202 }));
    try {
      const quoteResponse = await createStatus(quoterToken, {
        status: "Quoting a public FEP-044f remote post",
        quoted_status_id: quotedPostId,
      });
      expect(quoteResponse.status).toBe(200);
      const quote = await quoteResponse.json();
      expect(quote.quote.state).toBe("pending");
      expect(quote.quote.quoted_status).toBeNull();

      let hasQuoteRequest = false;
      let hasCreate = false;
      await vi.waitFor(async () => {
        const activities = await Promise.all(
          fetch.mock.calls.map(async ([input]) => {
            const request = input instanceof Request ? input : null;
            return request == null ? null : await request.clone().json();
          }),
        );
        hasQuoteRequest = activities.some(
          (activity) => activity?.type === "QuoteRequest",
        );
        hasCreate = activities.some((activity) => activity?.type === "Create");
        if (!hasQuoteRequest || !hasCreate)
          throw new Error("Quote activities were not sent yet");
      });
      expect(hasQuoteRequest).toBe(true);

      const objectResponse = await app.request(`/@quote-quoter/${quote.id}`, {
        headers: { Accept: "application/activity+json" },
      });
      const object = await objectResponse.json();
      expect(object.quote).toBeUndefined();
      expect(object.quoteUrl).toBe(quotedPostIri);
      expect(object.quoteAuthorization).toBeUndefined();
      expect(object.content).not.toContain("quote-inline");
      expect(JSON.stringify(object.tag ?? [])).not.toContain(quotedPostIri);

      const activities = await Promise.all(
        fetch.mock.calls.map(async ([input]) =>
          input instanceof Request ? await input.clone().json() : null,
        ),
      );
      const created = activities.find(
        (activity) => activity?.type === "Create",
      );
      expect(created?.object.quoteUrl).toBe(quotedPostIri);
      expect(created?.object).not.toHaveProperty("quote");
      expect(created?.object).not.toHaveProperty("quoteAuthorization");
      expect(created?.object.content).not.toContain("quote-inline");
      expect(JSON.stringify(created?.object.tag ?? [])).not.toContain(
        quotedPostIri,
      );
      const request = activities.find(
        (activity) => activity?.type === "QuoteRequest",
      );
      expect(request?.instrument).toMatchObject({
        quote: quotedPostIri,
        quoteUrl: quotedPostIri,
      });
      expect(request?.instrument.content).toContain("quote-inline");
    } finally {
      fetch.mockRestore();
    }
  });

  it("requests authorization for cached remote followers-only quotes from approved followers", async () => {
    const remoteAccountId = uuidv7();
    const quotedPostId = uuidv7();
    const quotedPostIri = `https://remote.test/@followers-author/${quotedPostId}`;

    await db.insert(instances).values({ host: "remote.test" });
    await db.insert(accounts).values({
      id: remoteAccountId,
      iri: "https://remote.test/@followers-author",
      type: "Person",
      name: "Followers-only remote author",
      handle: "@followers-author@remote.test",
      bioHtml: "",
      protected: false,
      inboxUrl: "https://remote.test/@followers-author/inbox",
      followersUrl: "https://remote.test/@followers-author/followers",
      sharedInboxUrl: "https://remote.test/inbox",
      instanceHost: "remote.test",
    });
    await db.insert(follows).values({
      iri: `https://remote.test/follows/${crypto.randomUUID()}`,
      followingId: remoteAccountId,
      followerId: quoter.id,
      approved: new Date(),
    });
    await db.insert(posts).values({
      id: quotedPostId,
      iri: quotedPostIri,
      type: "Note",
      accountId: remoteAccountId,
      visibility: "public",
      quoteApprovalPolicy: "followers",
      content: "Followers-only remote post",
      contentHtml: "<p>Followers-only remote post</p>\n",
      url: quotedPostIri,
      published: new Date(),
    });

    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 202 }));
    try {
      const quoteResponse = await createStatus(quoterToken, {
        status: "Quoting a followers-only remote post as an approved follower",
        quoted_status_id: quotedPostId,
      });
      expect(quoteResponse.status).toBe(200);
      const quote = await quoteResponse.json();
      expect(quote.quote.state).toBe("pending");
      let hasQuoteRequest = false;
      await vi.waitFor(async () => {
        const activities = await Promise.all(
          fetch.mock.calls.map(async ([input]) => {
            const request = input instanceof Request ? input : null;
            return request == null ? null : await request.clone().json();
          }),
        );
        hasQuoteRequest = activities.some(
          (activity) => activity?.type === "QuoteRequest",
        );
        if (!hasQuoteRequest) throw new Error("QuoteRequest was not sent yet");
      });
      expect(hasQuoteRequest).toBe(true);
      const objectResponse = await app.request(`/@quote-quoter/${quote.id}`, {
        headers: { Accept: "application/activity+json" },
      });
      const object = await objectResponse.json();
      expect(object).not.toHaveProperty("quote");
      expect(object).not.toHaveProperty("quoteUrl");
      expect(object).not.toHaveProperty("quoteAuthorization");
      const activities = await Promise.all(
        fetch.mock.calls.map(async ([input]) =>
          input instanceof Request ? await input.clone().json() : null,
        ),
      );
      const request = activities.find(
        (activity) => activity?.type === "QuoteRequest",
      );
      expect(request?.instrument).toMatchObject({
        quote: quotedPostIri,
        quoteUrl: quotedPostIri,
      });
    } finally {
      fetch.mockRestore();
    }
  });

  it("does not silently accept followers-only quotes from non-followers", async () => {
    expect.assertions(1);

    const remoteAccountId = uuidv7();
    const quotedPostId = uuidv7();
    const quotedPostIri = `https://remote.test/@followers-author2/${quotedPostId}`;

    await db.insert(instances).values({ host: "remote.test" });
    await db.insert(accounts).values({
      id: remoteAccountId,
      iri: "https://remote.test/@followers-author2",
      type: "Person",
      name: "Followers-only remote author 2",
      handle: "@followers-author2@remote.test",
      bioHtml: "",
      protected: false,
      inboxUrl: "https://remote.test/@followers-author2/inbox",
      followersUrl: "https://remote.test/@followers-author2/followers",
      sharedInboxUrl: "https://remote.test/inbox",
      instanceHost: "remote.test",
    });
    await db.insert(posts).values({
      id: quotedPostId,
      iri: quotedPostIri,
      type: "Note",
      accountId: remoteAccountId,
      visibility: "public",
      quoteApprovalPolicy: "followers",
      content: "Followers-only remote post",
      contentHtml: "<p>Followers-only remote post</p>\n",
      url: quotedPostIri,
      published: new Date(),
    });

    const quoteResponse = await createStatus(quoterToken, {
      status: "Quoting a followers-only remote post without following",
      quoted_status_id: quotedPostId,
    });
    expect(quoteResponse.status).toBe(422);
  });

  it("returns revoked quote state when a quote is revoked", async () => {
    expect.assertions(7);

    const quotedResponse = await createStatus(authorToken, {
      status: "Quoted post",
    });
    expect(quotedResponse.status).toBe(200);
    const quoted = await quotedResponse.json();

    const quoteResponse = await createStatus(quoterToken, {
      status: "Quoting this",
      quoted_status_id: quoted.id,
    });
    expect(quoteResponse.status).toBe(200);
    const quote = await quoteResponse.json();
    expect(quote.quote.state).toBe("accepted");

    const revokeResponse = await app.request(
      `/api/v1/statuses/${quoted.id}/quotes/${quote.id}/revoke`,
      {
        method: "POST",
        headers: {
          authorization: bearerAuthorization(authorToken),
        },
      },
    );
    expect(revokeResponse.status).toBe(200);
    const revoked = await revokeResponse.json();
    expect(revoked.quote.state).toBe("revoked");
    expect(revoked.quote.quoted_status).toBeNull();

    const quotedAgainResponse = await app.request(
      `/api/v1/statuses/${quoted.id}`,
      {
        headers: {
          authorization: bearerAuthorization(authorToken),
        },
      },
    );
    const quotedAgain = await quotedAgainResponse.json();
    expect(quotedAgain.quotes_count).toBe(0);
  });

  it("fans out an Update when revoking a local quote", async () => {
    expect.assertions(4);

    const followerAccountId = uuidv7();
    await db.insert(instances).values({ host: "remote.test" });
    await db.insert(accounts).values({
      id: followerAccountId,
      iri: "https://remote.test/@quoter-follower",
      type: "Person",
      name: "Quoter follower",
      handle: "@quoter-follower@remote.test",
      bioHtml: "",
      protected: false,
      inboxUrl: "https://remote.test/@quoter-follower/inbox",
      sharedInboxUrl: "https://remote.test/inbox",
      instanceHost: "remote.test",
    });
    await db.insert(follows).values({
      iri: `https://remote.test/@quoter-follower#follows/${crypto.randomUUID()}`,
      followingId: quoter.id,
      followerId: followerAccountId,
      approved: new Date(),
    });

    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 202 }));
    try {
      const quotedResponse = await createStatus(authorToken, {
        status: "Quoted post",
      });
      expect(quotedResponse.status).toBe(200);
      const quoted = await quotedResponse.json();

      const quoteResponse = await createStatus(quoterToken, {
        status: "Quoting this",
        quoted_status_id: quoted.id,
      });
      expect(quoteResponse.status).toBe(200);
      const quote = await quoteResponse.json();

      const revokeResponse = await app.request(
        `/api/v1/statuses/${quoted.id}/quotes/${quote.id}/revoke`,
        {
          method: "POST",
          headers: {
            authorization: bearerAuthorization(authorToken),
          },
        },
      );
      expect(revokeResponse.status).toBe(200);

      const isRemoteInboxCall = (
        call: [string | URL | Request, RequestInit?],
      ) =>
        call[0] instanceof Request &&
        call[0].url === "https://remote.test/inbox";
      const findUpdate = async () => {
        for (const call of fetch.mock.calls) {
          if (!isRemoteInboxCall(call)) continue;
          const request = call[0] as Request;
          const body = await request.clone().json();
          if (body?.type === "Update") return body;
        }
        return null;
      };
      let activity: Record<string, unknown> | null = null;
      await vi.waitFor(async () => {
        activity = await findUpdate();
        if (activity == null) {
          throw new Error("Update was not fanned out");
        }
      });
      if (activity == null) throw new Error("Update activity not captured");
      // The Note no longer carries `quoteAuthorization` since the revocation
      // cleared `quoteAuthorizationIri`.
      const object = (activity as { object: Record<string, unknown> }).object;
      expect(object.quoteAuthorization).toBeUndefined();
    } finally {
      fetch.mockRestore();
    }
  });

  it("fans out an Update when revoking a legacy local quote without an authorization IRI", async () => {
    expect.assertions(3);

    const followerAccountId = uuidv7();
    const quotedPostId = uuidv7();
    const quotingPostId = uuidv7();
    const quotedPostIri = `https://hollo.test/@quote-author/${quotedPostId}`;
    const quotingPostIri = `https://hollo.test/@quote-quoter/${quotingPostId}`;
    await db.insert(instances).values({ host: "remote.test" });
    await db.insert(accounts).values({
      id: followerAccountId,
      iri: "https://remote.test/@quoter-follower",
      type: "Person",
      name: "Quoter follower",
      handle: "@quoter-follower@remote.test",
      bioHtml: "",
      protected: false,
      inboxUrl: "https://remote.test/@quoter-follower/inbox",
      sharedInboxUrl: "https://remote.test/inbox",
      instanceHost: "remote.test",
    });
    await db.insert(follows).values({
      iri: `https://remote.test/@quoter-follower#follows/${crypto.randomUUID()}`,
      followingId: quoter.id,
      followerId: followerAccountId,
      approved: new Date(),
    });
    await db.insert(posts).values([
      {
        id: quotedPostId,
        iri: quotedPostIri,
        type: "Note",
        accountId: author.id,
        visibility: "public",
        content: "Legacy quoted post",
        contentHtml: "<p>Legacy quoted post</p>\n",
        url: quotedPostIri,
        quotesCount: 1,
        published: new Date(),
      },
      {
        id: quotingPostId,
        iri: quotingPostIri,
        type: "Note",
        accountId: quoter.id,
        quoteTargetId: quotedPostId,
        quoteTargetIri: quotedPostIri,
        quoteState: "accepted",
        quoteAuthorizationIri: null,
        visibility: "public",
        content: "Legacy local quote",
        contentHtml: "<p>Legacy local quote</p>\n",
        url: quotingPostIri,
        published: new Date(),
      },
    ]);

    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 202 }));
    try {
      const revokeResponse = await app.request(
        `/api/v1/statuses/${quotedPostId}/quotes/${quotingPostId}/revoke`,
        {
          method: "POST",
          headers: {
            authorization: bearerAuthorization(authorToken),
          },
        },
      );
      expect(revokeResponse.status).toBe(200);

      const isRemoteInboxCall = (
        call: [string | URL | Request, RequestInit?],
      ) =>
        call[0] instanceof Request &&
        call[0].url === "https://remote.test/inbox";
      const findUpdate = async () => {
        for (const call of fetch.mock.calls) {
          if (!isRemoteInboxCall(call)) continue;
          const request = call[0] as Request;
          const body = await request.clone().json();
          if (body?.type === "Update") return body;
        }
        return null;
      };
      let activity: Record<string, unknown> | null = null;
      await vi.waitFor(async () => {
        activity = await findUpdate();
        if (activity == null) {
          throw new Error("Update was not fanned out for legacy local quote");
        }
      });
      if (activity == null) throw new Error("Update activity not captured");
      const object = (activity as { object: Record<string, unknown> }).object;
      expect(object).toBeDefined();
      expect(object.quoteAuthorization).toBeUndefined();
    } finally {
      fetch.mockRestore();
    }
  });

  it("sends a QuoteAuthorization deletion when revoking a remote quote", async () => {
    expect.assertions(7);

    const remoteAccountId = uuidv7();
    const quotedPostId = uuidv7();
    const quotingPostId = uuidv7();
    const quotedPostIri = `https://hollo.test/@quote-author/${quotedPostId}`;
    const quotingPostIri = `https://remote.test/@quoter/${quotingPostId}`;
    const quoteAuthorizationIri = `${quotedPostIri}/quote_authorizations/${quotingPostId}`;

    await db.insert(instances).values({ host: "remote.test" });
    await db.insert(accounts).values({
      id: remoteAccountId,
      iri: "https://remote.test/@quoter",
      type: "Person",
      name: "Remote quoter",
      handle: "@quoter@remote.test",
      bioHtml: "",
      protected: false,
      inboxUrl: "https://remote.test/@quoter/inbox",
      sharedInboxUrl: "https://remote.test/inbox",
      instanceHost: "remote.test",
    });
    await db.insert(posts).values([
      {
        id: quotedPostId,
        iri: quotedPostIri,
        type: "Note",
        accountId: author.id,
        visibility: "public",
        content: "Quoted post",
        contentHtml: "<p>Quoted post</p>\n",
        url: quotedPostIri,
        quotesCount: 1,
        published: new Date(),
      },
      {
        id: quotingPostId,
        iri: quotingPostIri,
        type: "Note",
        accountId: remoteAccountId,
        quoteTargetId: quotedPostId,
        quoteTargetIri: quotedPostIri,
        quoteState: "accepted",
        quoteAuthorizationIri,
        visibility: "public",
        content: "Remote quote",
        contentHtml: "<p>Remote quote</p>\n",
        url: quotingPostIri,
        published: new Date(),
      },
    ]);

    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 202 }));
    try {
      const revokeResponse = await app.request(
        `/api/v1/statuses/${quotedPostId}/quotes/${quotingPostId}/revoke`,
        {
          method: "POST",
          headers: {
            authorization: bearerAuthorization(authorToken),
          },
        },
      );

      expect(revokeResponse.status).toBe(200);
      const revoked = await revokeResponse.json();
      expect(revoked.quote.state).toBe("revoked");

      const isRemoteInboxCall = ([input]: [
        string | URL | Request,
        RequestInit?,
      ]) => {
        const url = input instanceof Request ? input.url : input.toString();
        return url === "https://remote.test/inbox";
      };
      await vi.waitFor(() => {
        if (!fetch.mock.calls.some(isRemoteInboxCall)) {
          throw new Error("Quote authorization deletion was not sent");
        }
      });
      const matchingCall = fetch.mock.calls.find(isRemoteInboxCall);
      expect(matchingCall).toBeDefined();
      const request = matchingCall?.[0];
      expect(request).toBeInstanceOf(Request);
      const activity =
        request instanceof Request ? await request.clone().json() : null;
      expect(activity.type).toBe("Delete");
      expect(activity.object.type).toBe("QuoteAuthorization");
      expect(activity.object.id).toBe(quoteAuthorizationIri);
    } finally {
      fetch.mockRestore();
    }
  });
});

describe("DELETE /api/v1/statuses/:id", { concurrent: false }, () => {
  let client: Awaited<ReturnType<typeof createOAuthApplication>>;
  let account: Awaited<ReturnType<typeof createAccount>>;
  let accessToken: Awaited<ReturnType<typeof getAccessToken>>;

  beforeEach(async () => {
    await cleanDatabase();

    account = await createAccount({ generateKeyPair: true });
    client = await createOAuthApplication({ scopes: ["write:statuses"] });
    accessToken = await getAccessToken(client, account, ["write:statuses"]);
  });

  it("deletes the authenticated account's own status", async () => {
    const postId = uuidv7();
    await db.insert(posts).values({
      id: postId,
      iri: `https://hollo.test/@hollo/${postId}`,
      type: "Note",
      accountId: account.id,
      visibility: "direct",
      summary: "Content warning",
      content: "Secret post",
      contentHtml: "<p>Secret post</p>",
      published: new Date(),
    });

    const response = await app.request(`/api/v1/statuses/${postId}`, {
      method: "DELETE",
      headers: { authorization: bearerAuthorization(accessToken) },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: postId,
      account: { id: account.id },
      content: "<p>Secret post</p>",
      text: "Secret post",
      spoiler_text: "Content warning",
    });
    expect(
      await db.query.posts.findFirst({ where: { id: { eq: postId } } }),
    ).toBeUndefined();
  });

  it("does not delete another local account's status", async () => {
    const otherAccount = await createAccount({ username: "other" });
    const postId = uuidv7();
    await db.insert(posts).values({
      id: postId,
      iri: `https://hollo.test/@other/${postId}`,
      type: "Note",
      accountId: otherAccount.id,
      visibility: "private",
      summary: "Private content warning",
      content: "Private post",
      contentHtml: "<p>Private post</p>",
      published: new Date(),
    });

    const response = await app.request(`/api/v1/statuses/${postId}`, {
      method: "DELETE",
      headers: { authorization: bearerAuthorization(accessToken) },
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Record not found" });
    expect(
      await db.query.posts.findFirst({ where: { id: { eq: postId } } }),
    ).toMatchObject({
      accountId: otherAccount.id,
      summary: "Private content warning",
      content: "Private post",
    });
  });

  it("does not delete a cached remote status", async () => {
    const remoteAccountId = uuidv7();
    await db.insert(instances).values({ host: "remote.test" });
    await db.insert(accounts).values({
      id: remoteAccountId,
      iri: "https://remote.test/users/remote",
      instanceHost: "remote.test",
      type: "Person",
      name: "Remote",
      handle: "@remote@remote.test",
      inboxUrl: "https://remote.test/users/remote/inbox",
    });
    const postId = uuidv7();
    await db.insert(posts).values({
      id: postId,
      iri: `https://remote.test/users/remote/statuses/${postId}`,
      type: "Note",
      accountId: remoteAccountId,
      visibility: "public",
      content: "Remote post",
      contentHtml: "<p>Remote post</p>",
      published: new Date(),
    });

    const response = await app.request(`/api/v1/statuses/${postId}`, {
      method: "DELETE",
      headers: { authorization: bearerAuthorization(accessToken) },
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Record not found" });
    expect(
      await db.query.posts.findFirst({ where: { id: { eq: postId } } }),
    ).toMatchObject({
      accountId: remoteAccountId,
      content: "Remote post",
    });
  });
});

describe("/api/v1/statuses/:id/reblog", { concurrent: false }, () => {
  let client: Awaited<ReturnType<typeof createOAuthApplication>>;
  let account: Awaited<ReturnType<typeof createAccount>>;
  let accessToken: Awaited<ReturnType<typeof getAccessToken>>;

  beforeEach(async () => {
    await cleanDatabase();

    account = await createAccount({ generateKeyPair: true });
    client = await createOAuthApplication({ scopes: ["write:statuses"] });
    accessToken = await getAccessToken(client, account, ["write:statuses"]);
  });

  it("does not carry quote_id on the boost wrapper when boosting a quote post", async () => {
    expect.assertions(5);

    // Create the quoted post
    const quotedPostId = uuidv7();
    await db.insert(posts).values({
      id: quotedPostId,
      iri: `https://hollo.test/@hollo/${quotedPostId}`,
      type: "Note",
      accountId: account.id,
      visibility: "public",
      content: "Original post",
      contentHtml: "<p>Original post</p>",
      published: new Date(),
    });

    // Create a quote post referencing the quoted post
    const quotePostId = uuidv7();
    await db.insert(posts).values({
      id: quotePostId,
      iri: `https://hollo.test/@hollo/${quotePostId}`,
      type: "Note",
      accountId: account.id,
      visibility: "public",
      content: "Quote post",
      contentHtml: "<p>Quote post</p>",
      quoteTargetId: quotedPostId,
      published: new Date(),
    });

    // Boost the quote post
    const response = await app.request(
      `/api/v1/statuses/${quotePostId}/reblog`,
      {
        method: "POST",
        headers: { authorization: bearerAuthorization(accessToken) },
      },
    );

    expect(response.status).toBe(200);
    const json = await response.json();

    // The outer boost wrapper must not carry quote_id
    expect(json.quote_id).toBeNull();
    // The inner reblog object must retain the quote_id
    expect(json.reblog).not.toBeNull();
    expect(json.reblog.id).toBe(quotePostId);
    expect(json.reblog.quote_id).toBe(quotedPostId);
  });

  it("does not carry a poll on the boost wrapper", async () => {
    expect.assertions(6);
    const pollId = uuidv7();
    await db.insert(polls).values({
      id: pollId,
      multiple: false,
      expires: new Date("2026-09-01T00:00:00.000Z"),
    });
    const pollPostId = uuidv7();
    await db.insert(posts).values({
      id: pollPostId,
      iri: `https://hollo.test/@hollo/${pollPostId}`,
      type: "Question",
      accountId: account.id,
      visibility: "public",
      content: "Which option?",
      contentHtml: "<p>Which option?</p>",
      pollId,
      published: new Date(),
    });

    const response = await app.request(
      `/api/v1/statuses/${pollPostId}/reblog`,
      {
        method: "POST",
        headers: { authorization: bearerAuthorization(accessToken) },
      },
    );

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.poll).toBeNull();
    expect(json.reblog).not.toBeNull();
    expect(json.reblog.poll.id).toBe(pollId);
    const sharingPost = await db.query.posts.findFirst({
      where: { sharingId: { eq: pollPostId } },
    });
    expect(sharingPost?.pollId).toBeNull();
    const originalPost = await db.query.posts.findFirst({
      where: { id: { eq: pollPostId } },
    });
    expect(originalPost?.pollId).toBe(pollId);
  });
});

describe("/api/v1/statuses visibility", { concurrent: false }, () => {
  let viewer: Awaited<ReturnType<typeof createAccount>>;
  let approvedAuthor: Awaited<ReturnType<typeof createAccount>>;
  let pendingAuthor: Awaited<ReturnType<typeof createAccount>>;
  let client: Awaited<ReturnType<typeof createOAuthApplication>>;
  let accessToken: Awaited<ReturnType<typeof getAccessToken>>;

  beforeEach(async () => {
    await cleanDatabase();

    viewer = await createAccount({ username: "viewer" });
    approvedAuthor = await createAccount({ username: "approved-author" });
    pendingAuthor = await createAccount({ username: "pending-author" });
    client = await createOAuthApplication({
      scopes: ["read:statuses"],
    });
    accessToken = await getAccessToken(client, viewer, ["read:statuses"]);

    await db.insert(follows).values([
      {
        iri: `https://hollo.test/follows/${crypto.randomUUID()}`,
        followingId: approvedAuthor.id,
        followerId: viewer.id,
        approved: new Date(),
      },
      {
        iri: `https://hollo.test/follows/${crypto.randomUUID()}`,
        followingId: pendingAuthor.id,
        followerId: viewer.id,
        approved: null,
      },
    ]);
  });

  it.each([
    { visibility: "public", status: 200, text: "Source", warning: "Warning" },
    { visibility: "unlisted", status: 200, text: null, warning: null },
    { visibility: "private", status: 404, text: "Source", warning: "Warning" },
    { visibility: "direct", status: 404, text: "Source", warning: "Warning" },
  ] as const)(
    "returns $status for $visibility status source with an app token",
    async ({ visibility, status, text, warning }) => {
      const token = await getClientCredentialToken(client, ["read:statuses"]);
      const id = uuidv7();
      await db.insert(posts).values({
        id,
        iri: `https://hollo.test/posts/${id}`,
        type: "Note",
        accountId: approvedAuthor.id,
        visibility,
        content: text,
        summary: warning,
        published: new Date(),
      });

      const response = await app.request(`/api/v1/statuses/${id}/source`, {
        headers: { authorization: bearerAuthorization(token) },
      });

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(
        status === 200
          ? { id, text: text ?? "", spoiler_text: warning ?? "" }
          : { error: "Record not found" },
      );
    },
  );

  it("limits status source to users who can view the post", async () => {
    const authorToken = await getAccessToken(client, approvedAuthor, [
      "read:statuses",
    ]);
    const recipientToken = await getAccessToken(client, pendingAuthor, [
      "read:statuses",
    ]);
    const approvedPostId = uuidv7();
    const pendingPostId = uuidv7();
    const directPostId = uuidv7();
    const text = "Source";
    const warning = "Warning";
    await db.insert(posts).values(
      (
        [
          {
            id: approvedPostId,
            accountId: approvedAuthor.id,
            visibility: "private",
          },
          {
            id: pendingPostId,
            accountId: pendingAuthor.id,
            visibility: "private",
          },
          {
            id: directPostId,
            accountId: approvedAuthor.id,
            visibility: "direct",
          },
        ] as const
      ).map((post): typeof posts.$inferInsert => ({
        ...post,
        iri: `https://hollo.test/posts/${post.id}`,
        type: "Note",
        content: text,
        summary: warning,
        published: new Date(),
      })),
    );
    await db.insert(mentions).values({
      postId: directPostId,
      accountId: pendingAuthor.id,
    });

    const cases = [
      { id: approvedPostId, token: accessToken, canView: true },
      { id: pendingPostId, token: accessToken, canView: false },
      { id: directPostId, token: accessToken, canView: false },
      { id: directPostId, token: authorToken, canView: true },
      { id: directPostId, token: recipientToken, canView: true },
    ];
    for (const { id, token, canView } of cases) {
      const response = await app.request(`/api/v1/statuses/${id}/source`, {
        headers: { authorization: bearerAuthorization(token) },
      });

      expect(response.status).toBe(canView ? 200 : 404);
      expect(await response.json()).toEqual(
        canView
          ? { id, text, spoiler_text: warning }
          : { error: "Record not found" },
      );
    }
  });

  it("keeps the status source authentication and not-found responses", async () => {
    const otherClient = await createOAuthApplication({ scopes: ["profile"] });
    const otherToken = await getClientCredentialToken(otherClient, ["profile"]);
    const missingId = uuidv7();
    const missingSource = `/api/v1/statuses/${missingId}/source`;

    const unauthenticated = await app.request(missingSource);
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toEqual({ error: "unauthorized" });

    const wrongScope = await app.request(missingSource, {
      headers: { authorization: bearerAuthorization(otherToken) },
    });
    expect(wrongScope.status).toBe(403);
    expect(await wrongScope.json()).toEqual({ error: "insufficient_scope" });

    for (const id of [missingId, "invalid"]) {
      const response = await app.request(`/api/v1/statuses/${id}/source`, {
        headers: { authorization: bearerAuthorization(accessToken) },
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Record not found" });
    }
  });

  it("allows private statuses from approved follows only", async () => {
    expect.assertions(4);

    const approvedPostId = uuidv7();
    const pendingPostId = uuidv7();

    await db.insert(posts).values([
      {
        id: approvedPostId,
        iri: `https://hollo.test/@approved-author/${approvedPostId}`,
        type: "Note",
        accountId: approvedAuthor.id,
        visibility: "private",
        content: "Approved followers-only post",
        contentHtml: "<p>Approved followers-only post</p>",
        published: new Date(),
      },
      {
        id: pendingPostId,
        iri: `https://hollo.test/@pending-author/${pendingPostId}`,
        type: "Note",
        accountId: pendingAuthor.id,
        visibility: "private",
        content: "Pending followers-only post",
        contentHtml: "<p>Pending followers-only post</p>",
        published: new Date(),
      },
    ]);

    const approvedResponse = await app.request(
      `/api/v1/statuses/${approvedPostId}`,
      {
        headers: {
          authorization: bearerAuthorization(accessToken),
        },
      },
    );
    const pendingResponse = await app.request(
      `/api/v1/statuses/${pendingPostId}`,
      {
        headers: {
          authorization: bearerAuthorization(accessToken),
        },
      },
    );

    expect(approvedResponse.status).toBe(200);
    expect(pendingResponse.status).toBe(404);

    const json = await approvedResponse.json();

    expect(json.id).toBe(approvedPostId);
    expect(json.visibility).toBe("private");
  });

  it("includes private ancestors from approved follows in status context", async () => {
    expect.assertions(4);

    const ancestorPostId = uuidv7();
    const childPostId = uuidv7();

    await db.insert(posts).values([
      {
        id: ancestorPostId,
        iri: `https://hollo.test/@approved-author/${ancestorPostId}`,
        type: "Note",
        accountId: approvedAuthor.id,
        visibility: "private",
        content: "Private ancestor",
        contentHtml: "<p>Private ancestor</p>",
        published: new Date(),
      },
      {
        id: childPostId,
        iri: `https://hollo.test/@approved-author/${childPostId}`,
        type: "Note",
        accountId: approvedAuthor.id,
        replyTargetId: ancestorPostId,
        inReplyToIri: `https://hollo.test/@approved-author/${ancestorPostId}`,
        visibility: "public",
        content: "Public reply",
        contentHtml: "<p>Public reply</p>",
        published: new Date(),
      },
    ]);

    const response = await app.request(
      `/api/v1/statuses/${childPostId}/context`,
      {
        headers: {
          authorization: bearerAuthorization(accessToken),
        },
      },
    );

    expect(response.status).toBe(200);

    const json = await response.json();

    expect(json.ancestors).toHaveLength(1);
    expect(json.ancestors[0].id).toBe(ancestorPostId);
    expect(json.descendants).toHaveLength(0);
  });
});

describe("/api/v1/statuses Article titles", { concurrent: false }, () => {
  let account: Awaited<ReturnType<typeof createAccount>>;
  let accessToken: Awaited<ReturnType<typeof getAccessToken>>;
  let remoteAuthorId: ReturnType<typeof uuidv7>;

  beforeEach(async () => {
    await cleanDatabase();

    account = await createAccount({ generateKeyPair: true });
    const client = await createOAuthApplication({
      scopes: ["read:statuses"],
    });
    accessToken = await getAccessToken(client, account, ["read:statuses"]);
    remoteAuthorId = uuidv7();
    await db.insert(instances).values({ host: "remote.test" });
    await db.insert(accounts).values({
      id: remoteAuthorId,
      iri: "https://remote.test/@blogger",
      type: "Person",
      name: "Blogger",
      handle: "@blogger@remote.test",
      bioHtml: "",
      protected: false,
      inboxUrl: "https://remote.test/@blogger/inbox",
      sharedInboxUrl: "https://remote.test/inbox",
      instanceHost: "remote.test",
    });
  });

  async function insertArticle(name: string) {
    const id = uuidv7();
    await db.insert(posts).values({
      id,
      iri: `https://remote.test/@blogger/articles/${id}`,
      type: "Article",
      accountId: remoteAuthorId,
      visibility: "public",
      name,
      content: "Body",
      contentHtml: "<p>Body</p>",
      published: new Date(),
    });
    return id;
  }

  async function getStatus(id: string) {
    const response = await app.request(`/api/v1/statuses/${id}`, {
      headers: { authorization: bearerAuthorization(accessToken) },
    });
    expect(response.status).toBe(200);
    return await response.json();
  }

  it("prepends the escaped title as a heading", async () => {
    expect.assertions(4);
    const id = await insertArticle("Why I left");
    const html = await insertArticle("<script>alert(1)</script> & co");

    expect((await getStatus(id)).content).toBe(
      "<h2>Why I left</h2><p>Body</p>",
    );
    expect((await getStatus(html)).content).toBe(
      "<h2>&lt;script&gt;alert(1)&lt;/script&gt; &amp; co</h2><p>Body</p>",
    );
  });

  it("keeps an entity-looking title verbatim", async () => {
    expect.assertions(2);
    const id = await insertArticle("&lt;script&gt;");

    expect((await getStatus(id)).content).toBe(
      "<h2>&amp;lt;script&amp;gt;</h2><p>Body</p>",
    );
  });

  it("includes the title in a reblogged status", async () => {
    expect.assertions(2);
    const articleId = await insertArticle("Shared title");
    const shareId = uuidv7();
    await db.insert(posts).values({
      id: shareId,
      iri: `https://hollo.test/@hollo/${shareId}`,
      type: "Article",
      accountId: account.id,
      sharingId: articleId,
      visibility: "public",
      published: new Date(),
    });

    const json = await getStatus(shareId);

    expect(json.reblog.content).toBe("<h2>Shared title</h2><p>Body</p>");
  });

  it("includes the title in an accepted quote but not in a pending one", async () => {
    expect.assertions(5);
    const articleId = await insertArticle("Quoted title");
    const acceptedId = uuidv7();
    const pendingId = uuidv7();
    await db.insert(posts).values([
      {
        id: acceptedId,
        iri: `https://hollo.test/@hollo/${acceptedId}`,
        type: "Note",
        accountId: account.id,
        visibility: "public",
        content: "Accepted",
        contentHtml: "<p>Accepted</p>",
        quoteTargetId: articleId,
        quoteState: "accepted",
        published: new Date(),
      },
      {
        id: pendingId,
        iri: `https://hollo.test/@hollo/${pendingId}`,
        type: "Note",
        accountId: account.id,
        visibility: "public",
        content: "Pending",
        contentHtml: "<p>Pending</p>",
        quoteTargetId: articleId,
        quoteState: "pending",
        published: new Date(),
      },
    ]);

    const accepted = await getStatus(acceptedId);
    expect(accepted.quote.quoted_status.content).toBe(
      "<h2>Quoted title</h2><p>Body</p>",
    );
    const pending = await getStatus(pendingId);
    expect(pending.quote.quoted_status).toBeNull();
    expect(JSON.stringify(pending)).not.toContain("Quoted title");
  });
});
