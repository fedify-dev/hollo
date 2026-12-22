import { eq } from "drizzle-orm";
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
  mutes,
  posts,
  timelinePosts,
} from "../../schema";
import { uuidv7 } from "../../uuid";

vi.mock("../../federation/timeline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../federation/timeline")>()),
  TIMELINE_INBOXES: true,
}));

it("filters stale replies, muted authors, and unaddressed posts before limiting inbox pages", async () => {
  await cleanDatabase();
  const owner = await createAccount({ username: "inbox-owner" });
  const author = await createAccount({ username: "inbox-author" });
  const mutedAuthor = await createAccount({ username: "inbox-muted" });
  const scopes = ["read:statuses", "read:lists"] as const;
  const client = await createOAuthApplication({ scopes: [...scopes] });
  const token = await getAccessToken(client, owner, [...scopes]);
  const listId = uuidv7();
  const eligibleId = uuidv7();
  const directId = uuidv7();
  const staleId = uuidv7();
  const mutedReplyId = uuidv7();
  await db.insert(lists).values({
    id: listId,
    accountOwnerId: owner.id,
    title: "Replies",
    repliesPolicy: "followed",
  });
  await db.insert(listMembers).values([
    { listId, accountId: author.id },
    { listId, accountId: mutedAuthor.id },
  ]);
  const muteId = uuidv7();
  await db.insert(mutes).values({
    id: muteId,
    accountId: owner.id,
    mutedAccountId: mutedAuthor.id,
  });
  await db.insert(posts).values(
    [eligibleId, directId, staleId, mutedReplyId].map((id) => ({
      id,
      iri: `https://hollo.test/notes/${id}`,
      accountId: id === mutedReplyId ? mutedAuthor.id : author.id,
      type: "Note" as const,
      visibility: id === directId ? ("direct" as const) : ("public" as const),
      published: new Date(),
      replyTargetId: id === mutedReplyId ? eligibleId : null,
      inReplyToIri:
        id === mutedReplyId
          ? `https://hollo.test/notes/${eligibleId}`
          : id === eligibleId
            ? null
            : "https://remote.test/notes/deleted",
    })),
  );
  await db.insert(mentions).values({ accountId: owner.id, postId: directId });
  await db.insert(timelinePosts).values(
    [eligibleId, directId, staleId, mutedReplyId].map((postId) => ({
      accountId: owner.id,
      postId,
    })),
  );
  await db.insert(listPosts).values(
    [eligibleId, staleId, mutedReplyId].map((postId) => ({
      listId,
      postId,
    })),
  );

  async function expectPages(homeId: string, listPostId: string) {
    for (const [path, expectedId] of [
      ["/home", homeId],
      [`/list/${listId}`, listPostId],
    ]) {
      const response = await app.request(`/api/v1/timelines${path}?limit=1`, {
        headers: { authorization: bearerAuthorization(token) },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([
        expect.objectContaining({ id: expectedId }),
      ]);
    }
  }

  await expectPages(directId, eligibleId);
  await db.delete(mutes).where(eq(mutes.id, muteId));
  await expectPages(mutedReplyId, mutedReplyId);
  await db
    .update(posts)
    .set({ visibility: "direct" })
    .where(eq(posts.id, mutedReplyId));
  await expectPages(directId, eligibleId);
});
