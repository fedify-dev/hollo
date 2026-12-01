import { sql } from "drizzle-orm";

import { type Post, posts } from "./schema";

export function isReply(
  post: Pick<Post, "replyTargetId" | "inReplyToIri">,
): boolean {
  return post.replyTargetId != null || post.inReplyToIri != null;
}

export function isTopLevelPost() {
  return sql`(${posts.replyTargetId} IS NULL AND ${posts.inReplyToIri} IS NULL)`;
}

export function isReplyPost() {
  return sql`(${posts.replyTargetId} IS NOT NULL OR ${posts.inReplyToIri} IS NOT NULL)`;
}
