import { expect, it, vi } from "vitest";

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
  listMembers,
  listPosts,
  lists,
  mentions,
  posts,
  timelinePosts,
} from "../../schema";
import { uuidv7 } from "../../uuid";

vi.mock("../../federation/timeline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../federation/timeline")>()),
  TIMELINE_INBOXES: true,
}));

it("filters stale replies before limiting home and list inbox pages", async () => {
  await cleanDatabase();
  const owner = await createAccount({ username: "inbox-owner" });
  const author = await createAccount({ username: "inbox-author" });
  const scopes = ["read:statuses", "read:lists"] as const;
  const client = await createOAuthApplication({ scopes: [...scopes] });
  const token = await getAccessToken(client, owner, [...scopes]);
  const listId = uuidv7();
  const eligibleId = uuidv7();
  const directId = uuidv7();
  const staleId = uuidv7();
  await db.insert(lists).values({
    id: listId,
    accountOwnerId: owner.id,
    title: "Replies",
    repliesPolicy: "followed",
  });
  await db.insert(listMembers).values({ listId, accountId: author.id });
  await db.insert(posts).values(
    [eligibleId, directId, staleId].map((id) => ({
      id,
      iri: `https://hollo.test/notes/${id}`,
      accountId: author.id,
      type: "Note" as const,
      visibility: id === directId ? ("direct" as const) : ("public" as const),
      published: new Date(),
      inReplyToIri:
        id === eligibleId ? null : "https://remote.test/notes/deleted",
    })),
  );
  await db.insert(mentions).values({ accountId: owner.id, postId: directId });
  await db.insert(timelinePosts).values(
    [eligibleId, directId, staleId].map((postId) => ({
      accountId: owner.id,
      postId,
    })),
  );
  await db.insert(listPosts).values(
    [eligibleId, staleId].map((postId) => ({
      listId,
      postId,
    })),
  );

  for (const [path, expectedId] of [
    ["/home", directId],
    [`/list/${listId}`, eligibleId],
  ]) {
    const response = await app.request(`/api/v1/timelines${path}?limit=1`, {
      headers: { authorization: bearerAuthorization(token) },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      expect.objectContaining({ id: expectedId }),
    ]);
  }
});
