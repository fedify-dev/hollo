import { describe, expect, it, vi } from "vitest";

import { observeMcpRemoteActor } from "./mcp-remote-actor";
import { createMcpRemoteLoader } from "./mcp-remote-loader";

const canonical = "https://origin.example/users/writer";
const signal = new AbortController().signal;

function fixture(handle = "writer@origin.example", actorId = canonical) {
  const loader = createMcpRemoteLoader(signal);
  return {
    ...loader,
    documentLoader: vi.fn(async (documentUrl: string) => ({
      documentUrl,
      contextUrl: null,
      document: {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: actorId,
        type: "Person",
        preferredUsername: "writer",
      },
    })),
    webFinger: vi.fn(async (_requested: string): Promise<unknown> => ({
      subject: `acct:${handle}`,
      links: [
        { rel: "self", type: "application/activity+json", href: canonical },
      ],
    })),
  };
}

describe("MCP remote actor resolution", () => {
  it("does not treat a UI-style leading @ in an acct subject as confirmation", async () => {
    const loader = fixture("@writer@origin.example");
    expect(
      await observeMcpRemoteActor(loader, "@writer@origin.example"),
    ).toBeNull();
    expect(loader.documentLoader).not.toHaveBeenCalled();
  });

  it("accepts a WebFinger-confirmed handle on a delegated domain", async () => {
    const loader = fixture("writer@profile.example");
    expect(
      await observeMcpRemoteActor(loader, "@writer@PROFILE.example"),
    ).toMatchObject({
      handle: "@writer@profile.example",
      actor: { id: new URL(canonical) },
    });
    expect(loader.webFinger).toHaveBeenCalledWith("writer@profile.example");
    expect(loader.documentLoader).toHaveBeenCalledWith(canonical);
  });

  it("confirms the actor's claimed handle before accepting a URL lookup", async () => {
    const loader = fixture();
    expect(
      await observeMcpRemoteActor(
        loader,
        "https://origin.example/@writer",
        canonical,
      ),
    ).toMatchObject({ handle: "@writer@origin.example" });
    expect(loader.webFinger).toHaveBeenCalledWith("writer@origin.example");
    expect(
      await observeMcpRemoteActor(
        fixture("different@origin.example"),
        canonical,
      ),
    ).toBeNull();
  });

  it("rejects a matching WebFinger subject whose self link names a different actor", async () => {
    const loader = fixture();
    loader.webFinger.mockResolvedValueOnce({
      subject: "acct:writer@origin.example",
      links: [
        {
          rel: "self",
          type: "application/activity+json",
          href: "https://origin.example/users/someone-else",
        },
      ],
    });
    expect(await observeMcpRemoteActor(loader, canonical)).toBeNull();
    expect(loader.documentLoader).toHaveBeenCalledTimes(1);
  });

  it("rejects an actor ID or document from another origin before WebFinger confirmation", async () => {
    const foreign = "https://other.example/users/writer";
    const idMismatch = fixture(undefined, foreign);
    expect(await observeMcpRemoteActor(idMismatch, canonical)).toBeNull();
    expect(idMismatch.webFinger).not.toHaveBeenCalled();

    const documentMismatch = fixture();
    documentMismatch.documentLoader.mockImplementationOnce(async () => ({
      documentUrl: foreign,
      contextUrl: null,
      document: {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: canonical,
        type: "Person",
        preferredUsername: "writer",
      },
    }));
    expect(await observeMcpRemoteActor(documentMismatch, canonical)).toBeNull();
    expect(documentMismatch.webFinger).not.toHaveBeenCalled();
  });

  it("rejects unrelated actor IDs and ambiguous WebFinger self links", async () => {
    expect(
      await observeMcpRemoteActor(
        fixture(undefined, `${canonical}-other`),
        "writer@origin.example",
      ),
    ).toBeNull();
    const loader = fixture();
    loader.webFinger.mockResolvedValueOnce({
      subject: "acct:writer@origin.example",
      links: [canonical, `${canonical}-other`].map((href) => ({
        rel: "self",
        type: "application/activity+json",
        href,
      })),
    });
    expect(
      await observeMcpRemoteActor(loader, "writer@origin.example"),
    ).toBeNull();
    expect(loader.documentLoader).not.toHaveBeenCalled();
  });
});
