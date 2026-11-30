import {
  type AuthInfo,
  type McpServer,
  requireScopes,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { z } from "zod";

import type { DatabaseLike } from "./db";
import { withPostgresQueryCancellation } from "./db-cancel";
import {
  checkMcpReadAccess,
  createMcpDirectReads,
  type McpReadContext,
} from "./mcp-direct-reads";
import { isMcpPostVisible } from "./mcp-post-observations";
import { createMcpLocalReads, McpReadError } from "./mcp-read";
import { McpRemoteWriteUnauthorized } from "./mcp-remote-write";
import { createMcpThreadReads } from "./mcp-thread";
import type { McpScope } from "./schema";
import { isUuid } from "./uuid";

const localReads = (ctx: McpReadContext) =>
  createMcpLocalReads(isMcpPostVisible, undefined, ctx.postPermissions);
const direct = createMcpDirectReads();
const thread = createMcpThreadReads();

const text = z.string().trim().min(1).max(2048);
const url = text.refine((value) => {
  if (!URL.canParse(value)) return false;
  const parsed = new URL(value);
  return (
    (parsed.protocol === "https:" || parsed.protocol === "http:") &&
    parsed.username === "" &&
    parsed.password === ""
  );
}, "Enter an HTTP or HTTPS URL without credentials.");
const page = {
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().min(1).max(128).optional(),
};

const postOutput = z.strictObject({
  id: z.string(),
  iri: z.string(),
  url: z.string(),
  author: z.strictObject({ id: z.string(), handle: z.string() }),
  title: z.string().nullable(),
  summary: z.string().nullable(),
  text: z.string().nullable(),
  published: z.iso.datetime().nullable(),
  visibility: z.enum(["public", "unlisted", "private", "direct"]),
});
const accountOutput = z.strictObject({
  id: z.string(),
  iri: z.string(),
  name: z.string(),
  handle: z.string(),
  url: z.string(),
  bio: z.string().nullable(),
});
const postPage = z.strictObject({
  posts: z.array(postOutput),
  next_cursor: z.string().nullable(),
});
const searchPosts = {
  posts: z.array(postOutput),
  next_posts_cursor: z.string().nullable(),
};
const searchAccounts = {
  accounts: z.array(accountOutput),
  next_accounts_cursor: z.string().nullable(),
};
const searchOutput = z
  .union([
    z.strictObject(searchPosts),
    z.strictObject(searchAccounts),
    z.strictObject({ ...searchPosts, ...searchAccounts }),
  ])
  .meta({ type: "object" });
const threadPost = postOutput.extend({
  reply_to: z.string().nullable(),
  stored: z.boolean().optional(),
});
const threadOutput = z.strictObject({
  post: threadPost,
  ancestors: z.array(threadPost),
  replies: z.array(threadPost),
  truncated: z.boolean(),
  backfill: z.strictObject({
    status: z.enum(["not_requested", "finished", "partial"]),
    reasons: z.array(
      z.enum(["limit", "remote_unavailable", "storage_failed", "local_only"]),
    ),
  }),
});
const timelineInput = z
  .union([
    z.strictObject({ ...page, type: z.literal("home") }),
    z.strictObject({ ...page, type: z.literal("list"), list_id: z.uuid() }),
    z.strictObject({
      ...page,
      type: z.literal("list"),
      list_name: z.string().trim().min(1),
    }),
  ])
  .meta({ type: "object" });
const timelineOutput = z
  .union([
    postPage,
    z.strictObject({
      candidates: z.array(z.strictObject({ id: z.string(), name: z.string() })),
      candidates_truncated: z.boolean(),
    }),
  ])
  .meta({ type: "object" });

type ToolAccess = {
  local: URL;
  request: Request;
  initialAuth: AuthInfo;
  authenticate: (database: DatabaseLike) => Promise<AuthInfo | null>;
};

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

export function registerMcpTools(server: McpServer, access: ToolAccess) {
  function register<S extends StandardSchemaWithJSON>(
    name: string,
    description: string,
    scope: McpScope,
    inputSchema: S,
    outputSchema: StandardSchemaWithJSON,
    run: (
      context: McpReadContext,
      input: StandardSchemaWithJSON.InferOutput<S>,
    ) => Promise<object | null>,
    remote = false,
  ) {
    server.registerTool<StandardSchemaWithJSON, StandardSchemaWithJSON>(
      name,
      {
        description,
        inputSchema,
        outputSchema,
        annotations: {
          readOnlyHint: !remote,
          destructiveHint: false,
          openWorldHint: remote,
        },
        scopeChallenge: requireScopes(scope),
      },
      async (input, ctx) => {
        const owner = access.initialAuth.extra?.accountOwnerId;
        if (
          typeof owner !== "string" ||
          !isUuid(owner) ||
          !access.initialAuth.scopes.includes(scope)
        ) {
          return toolError(
            "The MCP credential is not authorized for this tool.",
          );
        }
        const signal = AbortSignal.any([
          access.request.signal,
          ctx.mcpReq.signal,
        ]);
        const context: McpReadContext = {
          owner,
          postPermissions: {
            followers: access.initialAuth.scopes.includes("mcp:followers"),
            direct: access.initialAuth.scopes.includes("mcp:direct"),
            directThread:
              name === "get_thread" &&
              access.initialAuth.scopes.includes("mcp:direct") &&
              access.initialAuth.scopes.includes("mcp:direct-thread"),
          },
          local: access.local,
          signal,
          async authorize(database) {
            const current = await access.authenticate(database);
            return (
              current != null &&
              current.token === access.initialAuth.token &&
              current.clientId === access.initialAuth.clientId &&
              current.resource?.href === access.initialAuth.resource?.href &&
              current.extra?.accountOwnerId === owner &&
              current.scopes.includes(scope) &&
              (!context.postPermissions?.followers ||
                current.scopes.includes("mcp:followers")) &&
              (!context.postPermissions?.direct ||
                current.scopes.includes("mcp:direct")) &&
              (!context.postPermissions?.directThread ||
                current.scopes.includes("mcp:direct-thread"))
            );
          },
        };
        try {
          const result = await withPostgresQueryCancellation(
            signal,
            async () => {
              await checkMcpReadAccess(context);
              // The SDK has already parsed this with the same inputSchema.
              const result = await run(
                context,
                input as StandardSchemaWithJSON.InferOutput<S>,
              );
              await checkMcpReadAccess(context);
              return result;
            },
          );
          if (result == null)
            return toolError("The requested item is unavailable.");
          const serialized = JSON.stringify(result);
          return {
            structuredContent: JSON.parse(serialized) as Record<
              string,
              unknown
            >,
            content: [{ type: "text" as const, text: serialized }],
          };
        } catch (error) {
          if (
            error instanceof McpReadError ||
            error instanceof McpRemoteWriteUnauthorized
          ) {
            return toolError(error.message);
          }
          if (signal.aborted) return toolError("The request was cancelled.");
          return toolError("The requested data could not be read.");
        }
      },
    );
  }

  register(
    "search",
    "Search stored post text or visible accounts. If a post page has a cursor, continue with type: posts even if the page is empty.",
    "mcp:read",
    z.strictObject({
      ...page,
      query: z.string().trim().min(1).max(256),
      type: z.enum(["posts", "accounts"]).optional(),
    }),
    searchOutput,
    (ctx, input) => localReads(ctx).search(ctx.owner, input),
  );
  register(
    "get_account",
    "Look up an account by handle or URL. May retrieve public profile details remotely.",
    "mcp:read",
    z.strictObject({ identifier: text, refresh: z.boolean().optional() }),
    accountOutput,
    (ctx, input) => direct.getAccount(ctx, input.identifier, input.refresh),
    true,
  );
  register(
    "get_post",
    "Read a post by URL. Refresh only checks remotely readable posts; protected posts are read locally.",
    "mcp:read",
    z.strictObject({ url, refresh: z.boolean().optional() }),
    z.strictObject({ post: postOutput, stale: z.boolean() }),
    (ctx, input) => direct.getPost(ctx, input.url, input.refresh),
    true,
  );
  register(
    "get_thread",
    "Read a thread within the granted permissions. Direct message thread access includes stored replies and ancestors when opening a direct message. Backfill only retrieves public or unlisted posts.",
    "mcp:read",
    z.strictObject({ url, backfill: z.boolean().optional() }),
    threadOutput,
    (ctx, input) => thread(ctx, input.url, input.backfill),
    true,
  );
  register(
    "list_account_posts",
    "List stored posts by an account within the granted permissions, optionally including pinned posts.",
    "mcp:read",
    z.strictObject({
      ...page,
      account: text,
      include_pinned: z.boolean().optional(),
    }),
    z
      .union([
        postPage,
        postPage.extend({
          pinned: z.array(postOutput),
          pinned_truncated: z.boolean(),
        }),
      ])
      .meta({ type: "object" }),
    (ctx, input) => localReads(ctx).listAccountPosts(ctx.owner, input),
  );
  register(
    "list_bookmarks",
    "List posts bookmarked by the authorized account within the granted permissions.",
    "mcp:bookmarks",
    z.strictObject(page),
    postPage,
    (ctx, input) => localReads(ctx).listBookmarks(ctx.owner, input),
  );
  register(
    "get_timeline",
    "Read the authorized account's home or list timeline within the granted permissions.",
    "mcp:timelines",
    timelineInput,
    timelineOutput,
    (ctx, input) => {
      if (!("list_id" in input))
        return localReads(ctx).getTimeline(ctx.owner, input);
      const { list_id, ...rest } = input;
      if (!isUuid(list_id)) throw new McpReadError("Choose a valid list ID.");
      return localReads(ctx).getTimeline(ctx.owner, { ...rest, list_id });
    },
  );
}
