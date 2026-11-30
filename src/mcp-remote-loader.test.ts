import { EventEmitter } from "node:events";
import { get, type RequestOptions } from "node:https";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { lookupMcpPublicAddress } from "./mcp-public-address";
import { createMcpRemoteLoader } from "./mcp-remote-loader";

const post = "https://origin.example/posts/1";
const signal = new AbortController().signal;
const activity = JSON.stringify({ id: post, type: "Note" });

function loaded(body: string, contentType: string) {
  return {
    response: new Response(body, { headers: { "Content-Type": contentType } }),
    bytes: Buffer.byteLength(body),
  };
}

vi.mock("node:https", () => ({ get: vi.fn() }));

function respond(
  statusCode: number,
  headers: Record<string, string>,
  body: string,
) {
  vi.mocked(get).mockImplementationOnce((_url, options, onResponse) => {
    expect((options as RequestOptions).lookup).toBe(lookupMcpPublicAddress);
    const request = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    const response = Object.assign(new PassThrough(), { statusCode, headers });
    queueMicrotask(() => {
      onResponse?.(response as never);
      response.end(Buffer.from(body));
    });
    return request as never;
  });
}

describe("MCP remote document loader", () => {
  it("charges byte budget when an individual transfer is cancelled", async () => {
    const fetch = vi.fn(
      async (_url: URL, _accept: string, active: AbortSignal) =>
        await new Promise<never>((_resolve, reject) => {
          active.addEventListener("abort", () => reject(active.reason), {
            once: true,
          });
        }),
    );
    const loader = createMcpRemoteLoader(signal, fetch);
    for (let index = 0; index < 4; index++) {
      const cancel = new AbortController();
      const pending = loader.documentLoader(post, { signal: cancel.signal });
      await Promise.resolve();
      cancel.abort();
      await expect(pending).rejects.toMatchObject({ reason: "aborted" });
    }
    await expect(loader.documentLoader(post)).rejects.toMatchObject({
      reason: "size",
    });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("uses the connection validator and enforces default transport status and size", async () => {
    for (const [statusCode, body, expected] of [
      [302, "", { reason: "response", status: 302, responseUrl: post }],
      [200, " ".repeat(512 * 1024 + 1), { reason: "size" }],
    ] as const) {
      respond(
        statusCode,
        { "content-type": "application/activity+json" },
        body,
      );
      const loader = createMcpRemoteLoader(signal);
      await expect(loader.documentLoader(post)).rejects.toMatchObject(expected);
    }
  });

  it("hands successful HTTPS responses and their Link metadata to Fedify", async () => {
    respond(
      200,
      {
        "content-type": "text/html",
        link: '</posts/1>; rel="alternate"; type="application/activity+json"',
      },
      "",
    );
    respond(200, { "content-type": "application/activity+json" }, activity);
    const loader = createMcpRemoteLoader(signal);
    expect(
      await loader.documentLoader("https://origin.example/display"),
    ).toMatchObject({
      documentUrl: post,
      document: { id: post, type: "Note" },
    });
  });

  it("shares request limits across objects and WebFinger", async () => {
    const fetch = vi.fn(async (_url: URL, accept: string) =>
      accept.startsWith("application/jrd")
        ? loaded("{}", "application/jrd+json")
        : loaded(activity, "application/activity+json"),
    );
    const loader = createMcpRemoteLoader(signal, fetch);
    await loader.webFinger("@writer@origin.example");
    expect(fetch.mock.calls[0][0].searchParams.get("resource")).toBe(
      "acct:writer@origin.example",
    );
    for (let index = 0; index < 31; index++) {
      await loader.documentLoader(post);
    }
    await expect(loader.documentLoader(post)).rejects.toMatchObject({
      reason: "requests",
    });
    expect(fetch).toHaveBeenCalledTimes(32);
  });

  it("stops cycles within an alternate chain without affecting later lookups", async () => {
    const alternate = "https://origin.example/alternate";
    respond(
      200,
      {
        "content-type": "text/html",
        link:
          "<" +
          alternate +
          '>; rel="alternate"; type="application/activity+json"',
      },
      "",
    );
    respond(
      200,
      {
        "content-type": "text/html",
        link:
          "<" + post + '>; rel="alternate"; type="application/activity+json"',
      },
      "",
    );
    const loader = createMcpRemoteLoader(signal);
    await expect(loader.documentLoader(post)).rejects.toMatchObject({
      reason: "response",
    });
    respond(200, { "content-type": "application/activity+json" }, activity);
    expect(await loader.documentLoader(post)).toMatchObject({
      documentUrl: post,
    });
  });

  it("uses local contexts and refuses unsupported destinations before requesting", async () => {
    const fetch = vi.fn(async () =>
      loaded(activity, "application/activity+json"),
    );
    const loader = createMcpRemoteLoader(signal, fetch);
    expect(
      (await loader.contextLoader("https://www.w3.org/ns/activitystreams"))
        .document,
    ).toBeTruthy();
    await expect(
      loader.documentLoader("http://origin.example/posts/1"),
    ).rejects.toMatchObject({ reason: "destination" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the same origin and budget for an alternate document", async () => {
    const fetch = vi.fn(async (url: URL) =>
      url.pathname === "/display"
        ? loaded(
            '<link rel="alternate" type="application/activity+json" href="/posts/1">',
            "text/html",
          )
        : loaded(activity, "application/activity+json"),
    );
    const loader = createMcpRemoteLoader(signal, fetch);
    const result = await loader.documentLoader(
      "https://origin.example/display",
    );
    expect(result.documentUrl).toBe(post);
    expect(result.document).toEqual({ id: post, type: "Note" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not dispatch requests after cancellation", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () =>
      loaded(activity, "application/activity+json"),
    );
    const loader = createMcpRemoteLoader(controller.signal, fetch);
    controller.abort();
    await expect(loader.documentLoader(post)).rejects.toMatchObject({
      reason: "aborted",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps malformed response details out of ActivityPub and WebFinger errors", async () => {
    const fetch = vi.fn(async (_url: URL, accept: string) =>
      loaded(
        "not valid JSON from the server",
        accept.startsWith("application/jrd")
          ? "application/jrd+json"
          : "application/activity+json",
      ),
    );
    const loader = createMcpRemoteLoader(signal, fetch);
    const expected = {
      reason: "response",
      message: "Remote document unavailable.",
    };
    await expect(loader.documentLoader(post)).rejects.toMatchObject(expected);
    await expect(
      loader.webFinger("reader@origin.example"),
    ).rejects.toMatchObject(expected);
    fetch.mockResolvedValueOnce(loaded("{}", "text/plain"));
    await expect(
      loader.webFinger("reader@origin.example"),
    ).rejects.toMatchObject(expected);
  });

  it("does not fetch an alternate document from another origin", async () => {
    const fetch = vi.fn(async () =>
      loaded(
        '<link rel="alternate" type="application/activity+json" href="https://other.example/posts/1">',
        "text/html",
      ),
    );
    const loader = createMcpRemoteLoader(signal, fetch);
    await expect(loader.documentLoader(post)).rejects.toMatchObject({
      reason: "destination",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("classifies the entire lookup's deadline separately from caller cancellation", async () => {
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(deadline.signal);
    try {
      const fetch = vi.fn(
        async (_url: URL, _accept: string, active: AbortSignal) =>
          await new Promise<never>((_resolve, reject) => {
            active.addEventListener("abort", () => reject(active.reason), {
              once: true,
            });
          }),
      );
      const loader = createMcpRemoteLoader(signal, fetch);
      const pending = loader.documentLoader(post);
      await Promise.resolve();
      deadline.abort();
      await expect(pending).rejects.toMatchObject({ reason: "timeout" });
      await expect(loader.documentLoader(post)).rejects.toMatchObject({
        reason: "timeout",
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });
});
