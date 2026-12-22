import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase } from "../tests/helpers";
import { createAccount } from "../tests/helpers/oauth";
import { db } from "./db";
import * as html from "./html";
import { mountMcp, type McpOptions } from "./mcp";
import {
  authenticateManualMcpToken,
  issueManualMcpToken,
  revokeManualMcpToken,
} from "./mcp-credentials";
import { bookmarks, lists, type McpScope, posts } from "./schema";
import { uuidv7 } from "./uuid";

const origin = "https://hollo.test";
const url = `${origin}/posts/example`;
const published = new Date("2025-01-02T03:04:05.678Z");
const versions = ["2026-07-28", "2025-11-25"] as const;
const tools = [
  "get_account",
  "get_post",
  "get_thread",
  "get_timeline",
  "list_account_posts",
  "list_bookmarks",
  "search",
];
type Version = "2026-07-28" | "2025-11-25";
type ObjectSchema = {
  type?: string;
  properties?: Record<string, { const?: string }>;
  anyOf?: ObjectSchema[];
  additionalProperties?: boolean;
  required?: string[];
};

function appFor(
  authenticate: McpOptions["authenticate"] = authenticateManualMcpToken,
) {
  const app = new Hono();
  mountMcp(app, { webOrigin: origin, authenticate });
  return app;
}

function request(
  app: Hono,
  token: string,
  version: Version,
  method: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal,
) {
  const headers = new Headers({
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "MCP-Protocol-Version": version,
  });
  if (version === "2026-07-28") {
    headers.set("Mcp-Method", method);
    if (typeof params.name === "string") headers.set("Mcp-Name", params.name);
    params = {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": {
          name: "Hollo test",
          version: "1",
        },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
  }
  return app.request("/mcp", {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function responseBody(response: Response) {
  const body = await response.text();
  const json = response.headers
    .get("Content-Type")
    ?.startsWith("text/event-stream")
    ? body
        .split(/\r?\n/)
        .find((line) => line.startsWith("data: "))
        ?.slice(6)
    : body;
  return JSON.parse(json ?? "");
}

async function seed(scopes: McpScope[]) {
  const owner = await createAccount();
  const token = await issueManualMcpToken(owner.id, {
    name: "Tool client",
    scopes,
    lifetimeDays: 1,
  });
  const post = uuidv7();
  await db.insert(posts).values({
    id: post,
    accountId: owner.id,
    type: "Note",
    visibility: "public",
    iri: url,
    published,
    contentHtml: "<p>Example text</p>",
  });
  await db.insert(bookmarks).values({
    accountOwnerId: owner.id,
    postId: post,
  });
  return { owner, token, post };
}

describe("MCP read-only tools", () => {
  beforeEach(cleanDatabase);

  it("looks up long titles accepted by list creation", async () => {
    const { owner, token } = await seed(["mcp:timelines"]);
    const title = "x".repeat(2049);
    const id = uuidv7();
    await db.insert(lists).values({ id, title, accountOwnerId: owner.id });
    const response = await request(
      appFor(),
      token.secret,
      "2026-07-28",
      "tools/call",
      {
        name: "get_timeline",
        arguments: { type: "list", list_name: title },
      },
    );
    expect(
      (await responseBody(response)).result.structuredContent,
    ).toMatchObject({ posts: [] });
  });

  it.each(["2026-07-28", "2025-11-25"] as const)(
    "lists the seven tools and runs public reads on %s",
    async (version) => {
      const { token, post, owner } = await seed(["mcp:read"]);
      const app = appFor();
      const listing = await request(app, token.secret, version, "tools/list");
      expect(listing.status).toBe(200);
      const list = (await responseBody(listing)).result.tools as {
        name: string;
        inputSchema: ObjectSchema;
        outputSchema: ObjectSchema;
      }[];
      expect(list.map(({ name }) => name).sort()).toEqual(tools);
      expect(
        list.every(
          ({ inputSchema, outputSchema }) =>
            inputSchema.type === "object" && outputSchema?.type === "object",
        ),
      ).toBe(true);
      const shapes = Object.fromEntries(
        list.map(({ name, outputSchema }) => [
          name,
          (outputSchema.anyOf ?? [outputSchema]).map((variant) => {
            expect(variant.additionalProperties).toBe(false);
            const keys = Object.keys(variant.properties ?? {}).sort();
            expect(variant.required?.toSorted()).toEqual(keys);
            return keys;
          }),
        ]),
      );
      expect(shapes).toEqual({
        get_account: [["bio", "handle", "id", "iri", "name", "url"]],
        get_post: [["post", "stale"]],
        get_thread: [["ancestors", "backfill", "post", "replies", "truncated"]],
        get_timeline: [
          ["next_cursor", "posts"],
          ["candidates", "candidates_truncated"],
        ],
        list_account_posts: [
          ["next_cursor", "posts"],
          ["next_cursor", "pinned", "pinned_truncated", "posts"],
        ],
        list_bookmarks: [["next_cursor", "posts"]],
        search: [
          ["next_posts_cursor", "posts"],
          ["accounts", "next_accounts_cursor"],
          ["accounts", "next_accounts_cursor", "next_posts_cursor", "posts"],
        ],
      });
      const timeline = list.find(({ name }) => name === "get_timeline")
        ?.inputSchema.anyOf;
      expect(
        timeline?.map(({ required, properties, additionalProperties }) => ({
          required: required?.toSorted(),
          options: Object.keys(properties ?? {}).toSorted(),
          type: properties?.type?.const,
          additionalProperties,
        })),
      ).toEqual([
        {
          required: ["type"],
          options: ["cursor", "limit", "type"],
          type: "home",
          additionalProperties: false,
        },
        {
          required: ["list_id", "type"],
          options: ["cursor", "limit", "list_id", "type"],
          type: "list",
          additionalProperties: false,
        },
        {
          required: ["list_name", "type"],
          options: ["cursor", "limit", "list_name", "type"],
          type: "list",
          additionalProperties: false,
        },
      ]);
      for (const [name, args, expected] of [
        ["search", { query: "Example" }, { posts: [{ id: post }] }],
        ["get_account", { identifier: "@hollo@hollo.test" }, { id: owner.id }],
        [
          "get_post",
          { url },
          {
            post: {
              id: post,
              text: "Example text",
              published: published.toISOString(),
            },
            stale: false,
          },
        ],
        [
          "get_thread",
          { url },
          { post: { id: post }, backfill: { status: "not_requested" } },
        ],
        [
          "list_account_posts",
          { account: "@hollo@hollo.test", include_pinned: true },
          { posts: [{ id: post }], pinned: [] },
        ],
      ] as const) {
        const response = await request(
          app,
          token.secret,
          version,
          "tools/call",
          { name, arguments: args },
        );
        expect(response.status).toBe(200);
        expect(
          (await responseBody(response)).result.structuredContent,
        ).toMatchObject(expected);
      }
    },
  );

  it.each(["2026-07-28", "2025-11-25"] as const)(
    "challenges missing tool scopes before execution on %s",
    async (version) => {
      const { token } = await seed(["mcp:read"]);
      const authenticate = vi.fn(authenticateManualMcpToken);
      const app = appFor(authenticate);
      for (const [name, scope] of [
        ["list_bookmarks", "mcp:bookmarks"],
        ["get_timeline", "mcp:timelines"],
      ]) {
        authenticate.mockClear();
        const response = await request(
          app,
          token.secret,
          version,
          "tools/call",
          { name, arguments: {} },
        );
        expect(response.status).toBe(403);
        const challenge = response.headers.get("WWW-Authenticate");
        expect(challenge).toContain('error="insufficient_scope"');
        expect(challenge).toContain(`scope="${scope}"`);
        expect(challenge).toContain(
          `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        );
        expect(authenticate).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("restricts personal results to the approved account and never substitutes the public scope", async () => {
    const { token, post } = await seed(["mcp:bookmarks"]);
    const other = await createAccount({ username: "other" });
    const personal = await issueManualMcpToken(other.id, {
      name: "Other",
      scopes: ["mcp:bookmarks", "mcp:timelines"],
      lifetimeDays: 1,
    });
    const app = appFor();
    const call = (secret: string, name: string, args: object) =>
      request(app, secret, "2025-11-25", "tools/call", {
        name,
        arguments: args,
      });
    expect(
      (await responseBody(await call(token.secret, "list_bookmarks", {})))
        .result.structuredContent,
    ).toMatchObject({ posts: [{ id: post }] });
    expect(
      (await responseBody(await call(personal.secret, "list_bookmarks", {})))
        .result.structuredContent,
    ).toMatchObject({ posts: [] });
    expect(
      (
        await responseBody(
          await call(personal.secret, "get_timeline", { type: "home" }),
        )
      ).result.structuredContent,
    ).toMatchObject({ posts: [] });
    expect(
      (await call(personal.secret, "search", { query: "Example" })).status,
    ).toBe(403);
  });

  it("keeps invalid tool inputs distinct from unknown tool names and unavailable objects", async () => {
    const { token } = await seed(["mcp:read"]);
    const app = appFor();
    const call = async (name: string, args: object) =>
      responseBody(
        await request(app, token.secret, "2025-11-25", "tools/call", {
          name,
          arguments: args,
        }),
      );
    expect((await call("get_post", { url: "not a URL" })).result).toMatchObject(
      { isError: true },
    );
    expect(
      (await call("get_post", { url: `${origin}/posts/missing` })).result,
    ).toMatchObject({
      isError: true,
      content: [{ text: "The requested item is unavailable." }],
    });
    expect((await call("publish_post", {})).error).toBeDefined();
  });

  it("requires the thread scope at execution and rechecks it before returning DMs", async () => {
    const scopes: McpScope[] = ["mcp:read", "mcp:direct", "mcp:direct-thread"];
    const { owner, token } = await seed(scopes);
    const legacy = await issueManualMcpToken(owner.id, {
      name: "Legacy client",
      scopes: scopes.slice(0, 2),
      lifetimeDays: 1,
    });
    const root = uuidv7();
    const reply = uuidv7();
    const dmUrl = `${origin}/posts/dm-root`;
    const replyHtml = "<p>Direct reply being rendered</p>";
    await db.insert(posts).values([
      {
        id: root,
        accountId: owner.id,
        type: "Note",
        visibility: "direct",
        iri: dmUrl,
        published,
      },
      {
        id: reply,
        accountId: owner.id,
        type: "Note",
        visibility: "direct",
        iri: `${origin}/posts/dm-reply`,
        contentHtml: replyHtml,
        published,
        replyTargetId: root,
        inReplyToIri: dmUrl,
      },
    ]);
    const thread = async (app: Hono, secret: string) =>
      (
        await responseBody(
          await request(app, secret, "2025-11-25", "tools/call", {
            name: "get_thread",
            arguments: { url: dmUrl, backfill: true },
          }),
        )
      ).result;
    expect(await thread(appFor(), legacy.secret)).toMatchObject({
      structuredContent: { post: { id: root }, ancestors: [], replies: [] },
    });
    expect(await thread(appFor(), token.secret)).toMatchObject({
      structuredContent: {
        post: { id: root },
        replies: [{ id: reply }],
        backfill: { status: "partial", reasons: ["local_only"] },
      },
    });

    const extract = vi.spyOn(html, "extractText");
    try {
      let recheckedAfterRendering = false;
      const narrowed = appFor(async (request, resource, database) => {
        const auth = await authenticateManualMcpToken(
          request,
          resource,
          database,
        );
        if (
          auth == null ||
          !extract.mock.calls.some(([value]) => value === replyHtml)
        )
          return auth;
        recheckedAfterRendering = true;
        return {
          ...auth,
          scopes: auth.scopes.filter((scope) => scope !== "mcp:direct-thread"),
        };
      });
      const denied = await thread(narrowed, token.secret);
      expect(recheckedAfterRendering).toBe(true);
      expect(denied).toMatchObject({ isError: true });
      expect(denied.structuredContent).toBeUndefined();
      expect(JSON.stringify(denied)).not.toContain(reply);
    } finally {
      extract.mockRestore();
    }
  });

  it("rechecks the real credential after transport authentication", async () => {
    const { owner, token } = await seed(["mcp:read"]);
    let calls = 0;
    const app = appFor(async (request, resource, database) => {
      if (++calls === 2) await revokeManualMcpToken(owner.id, token.id);
      return await authenticateManualMcpToken(request, resource, database);
    });
    const response = await request(
      app,
      token.secret,
      "2025-11-25",
      "tools/call",
      {
        name: "search",
        arguments: { query: "Example" },
      },
    );
    expect((await responseBody(response)).result).toMatchObject({
      isError: true,
    });
    expect(
      (await request(app, token.secret, "2025-11-25", "tools/list")).status,
    ).toBe(401);
  });

  it.each(["2026-07-28", "2025-11-25"] as const)(
    "rejects an unauthorized remote lookup before tool execution on %s",
    async (version) => {
      const { token } = await seed(["mcp:bookmarks"]);
      const authenticate = vi.fn(authenticateManualMcpToken);
      const response = await request(
        appFor(authenticate),
        token.secret,
        version,
        "tools/call",
        {
          name: "get_post",
          arguments: { url: "https://origin.example/posts/1", refresh: true },
        },
      );
      expect(response.status).toBe(403);
      expect(response.headers.get("WWW-Authenticate")).toContain(
        'scope="mcp:read"',
      );
      expect(authenticate).toHaveBeenCalledTimes(1);
    },
  );

  it.each(
    versions.flatMap((version) =>
      (["owner", "resource"] as const).map(
        (change) => [version, change] as const,
      ),
    ),
  )(
    "rejects changes in reauthorized identity on %s (%s)",
    async (version, change) => {
      const { token } = await seed(["mcp:read"]);
      let calls = 0;
      const app = appFor(async (request, resource, database) => {
        const credential = await authenticateManualMcpToken(
          request,
          resource,
          database,
        );
        if (++calls !== 2 || credential == null) return credential;
        return change === "owner"
          ? { ...credential, extra: { accountOwnerId: uuidv7() } }
          : { ...credential, resource: new URL("https://other.example/mcp") };
      });
      const response = await request(app, token.secret, version, "tools/call", {
        name: "search",
        arguments: { query: "Example" },
      });
      const result = (await responseBody(response)).result;
      expect(result).toMatchObject({ isError: true });
      expect(result.structuredContent).toBeUndefined();
    },
  );

  it.each(versions)(
    "stops a tool when the HTTP request is cancelled during reauthorization on %s",
    async (version) => {
      const { token } = await seed(["mcp:read"]);
      const controller = new AbortController();
      let calls = 0;
      const app = appFor(async (request, resource, database) => {
        const credential = await authenticateManualMcpToken(
          request,
          resource,
          database,
        );
        if (++calls === 2) controller.abort();
        return credential;
      });
      const response = await request(
        app,
        token.secret,
        version,
        "tools/call",
        {
          name: "search",
          arguments: { query: "Example" },
        },
        controller.signal,
      );
      expect(await response.text()).not.toContain('"structuredContent"');
      expect(calls).toBe(2);
    },
  );

  it.each(versions)(
    "rejects malformed structured output on %s",
    async (version) => {
      const { token } = await seed(["mcp:read"]);
      const extract = vi
        .spyOn(html, "extractText")
        .mockResolvedValueOnce(27 as unknown as string);
      try {
        const response = await request(
          appFor(),
          token.secret,
          version,
          "tools/call",
          {
            name: "get_post",
            arguments: { url },
          },
        );
        expect((await responseBody(response)).result).toMatchObject({
          isError: true,
          content: [
            { text: expect.stringContaining("Output validation error") },
          ],
        });
      } finally {
        extract.mockRestore();
      }
    },
  );
});
