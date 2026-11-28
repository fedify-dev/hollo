import { describe, expect, it, vi } from "vitest";

import { createMcpRemoteLoader, McpRemoteLoadError } from "./mcp-remote-loader";
import { observeMcpRemotePost } from "./mcp-remote-post";

const canonical = "https://origin.example/posts/1";
const actor = "https://origin.example/actors/writer";
const publicAudience = "https://www.w3.org/ns/activitystreams#Public";
const signal = new AbortController().signal;

function loaderFor(object: Record<string, unknown>, documentUrl = canonical) {
  const loader = createMcpRemoteLoader(signal);
  return {
    ...loader,
    documentLoader: vi.fn(async () => ({
      documentUrl,
      contextUrl: null,
      document: {
        "@context": "https://www.w3.org/ns/activitystreams",
        ...object,
      },
    })),
  };
}

describe("MCP remote post evidence", () => {
  it("accepts only a same-origin public post that agrees with a known canonical IRI", async () => {
    const publicPost = {
      type: "Note",
      id: canonical,
      attributedTo: actor,
      to: publicAudience,
    };
    expect(
      await observeMcpRemotePost(loaderFor(publicPost), canonical, canonical),
    ).toMatchObject({ kind: "public", object: { id: new URL(canonical) } });
    expect(
      await observeMcpRemotePost(
        loaderFor(publicPost),
        "https://origin.example/entry",
      ),
    ).toMatchObject({ kind: "public" });
    expect(
      await observeMcpRemotePost(
        loaderFor(publicPost, "https://other.example/entry"),
        canonical,
        canonical,
      ),
    ).toEqual({ kind: "unverified" });
    expect(
      await observeMcpRemotePost(
        loaderFor({ ...publicPost, id: `${canonical}2` }),
        canonical,
        canonical,
      ),
    ).toEqual({ kind: "unverified" });
  });

  it("does not suppress unlisted posts but requires canonical evidence for protected posts", async () => {
    expect(
      await observeMcpRemotePost(
        loaderFor({
          type: "Note",
          id: canonical,
          attributedTo: actor,
          cc: publicAudience,
        }),
        canonical,
        canonical,
      ),
    ).toMatchObject({ kind: "public", object: { id: new URL(canonical) } });
    for (const object of [
      {
        type: "Note",
        id: canonical,
        attributedTo: actor,
        to: `${actor}/followers`,
      },
      { type: "Tombstone", id: canonical },
    ]) {
      expect(
        await observeMcpRemotePost(loaderFor(object), canonical, canonical),
      ).toEqual({ kind: "non_public" });
      expect(
        await observeMcpRemotePost(
          loaderFor(object),
          "https://origin.example/entry",
          canonical,
        ),
      ).toEqual({ kind: "unverified" });
    }
    const missingAudience = {
      type: "Note",
      id: canonical,
      attributedTo: actor,
    };
    expect(
      await observeMcpRemotePost(
        loaderFor(missingAudience),
        canonical,
        canonical,
      ),
    ).toEqual({ kind: "unverified" });
  });

  it("classifies direct HTTP evidence without treating unsigned refusal as deletion", async () => {
    for (const [status, responseUrl, kind] of [
      [410, canonical, "non_public"],
      [410, "https://origin.example/alternate", "unverified"],
      [503, canonical, "temporary"],
      [401, canonical, "unverified"],
      [403, canonical, "unverified"],
      [404, canonical, "unverified"],
    ] as const) {
      const loader = createMcpRemoteLoader(signal, async () => {
        throw new McpRemoteLoadError("response", status, responseUrl);
      });
      expect(await observeMcpRemotePost(loader, canonical, canonical)).toEqual({
        kind,
      });
      expect(await observeMcpRemotePost(loader, canonical)).toEqual({
        kind: "unverified",
      });
    }
  });

  it("does not treat an alternate's HTTP 410 as canonical evidence", async () => {
    const alternate = "https://origin.example/posts/1.json";
    const body = `<link rel="alternate" type="application/activity+json" href="${alternate}">`;
    const fetch = vi.fn(async (url: URL) => {
      if (url.href === alternate) {
        throw new McpRemoteLoadError("response", 410, url.href);
      }
      return {
        response: new Response(body, {
          headers: { "Content-Type": "text/html" },
        }),
        bytes: Buffer.byteLength(body),
      };
    });
    const loader = createMcpRemoteLoader(signal, fetch);
    expect(await observeMcpRemotePost(loader, canonical, canonical)).toEqual({
      kind: "unverified",
    });
    expect(fetch.mock.calls.map(([url]) => url.href)).toEqual([
      canonical,
      alternate,
    ]);
  });
});
