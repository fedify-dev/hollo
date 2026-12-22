import { sql } from "drizzle-orm";

import { type Post, posts } from "./schema";

export function isReply(
  post: Pick<Post, "replyTargetId" | "inReplyToIri">,
): boolean {
  return post.replyTargetId != null || post.inReplyToIri != null;
}

export function isTopLevelPost(table = posts) {
  return sql`(${table.replyTargetId} IS NULL AND ${table.inReplyToIri} IS NULL)`;
}

export function isReplyPost(table = posts) {
  return sql`(${table.replyTargetId} IS NOT NULL OR ${table.inReplyToIri} IS NOT NULL)`;
}
