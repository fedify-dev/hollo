import {
  openPublicFetch,
  type PublicFetchSession,
} from "@fedify/vocab-runtime/internal";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fetchRemoteAttachment } from "./attachment";

vi.mock("@fedify/vocab-runtime/internal", () => ({
  openPublicFetch: vi.fn(),
}));

const open = vi.mocked(openPublicFetch);
const url = "https://media.example.test/path/image";

function mockSession(response: Response, target = url) {
  return {
    url: new URL(target),
    fetch: vi.fn<PublicFetchSession["fetch"]>().mockResolvedValue(response),
    close: vi.fn<PublicFetchSession["close"]>().mockResolvedValue(undefined),
  };
}

describe("fetchRemoteAttachment", () => {
  beforeEach(() => {
    open.mockReset();
  });

  it("opens and closes a session for each public redirect and reads before closing", async () => {
    const relative = "https://media.example.test/asset";
    const cdn = "https://cdn.example.test/asset";
    const first = mockSession(
      new Response("unused", {
        status: 302,
        headers: { Location: "../asset" },
      }),
    );
    const second = mockSession(
      new Response(null, { status: 307, headers: { Location: cdn } }),
      relative,
    );
    const response = new Response(Uint8Array.of(42), {
      headers: { "Content-Type": "image/webp" },
    });
    const read = vi.spyOn(response, "arrayBuffer");
    const final = mockSession(response, cdn);

    open.mockResolvedValueOnce(first);
    open.mockImplementationOnce(async () => {
      expect(first.close).toHaveBeenCalledOnce();
      return second;
    });
    open.mockImplementationOnce(async () => {
      expect(second.close).toHaveBeenCalledOnce();
      return final;
    });

    const result = await fetchRemoteAttachment(url, "image/png");
    expect(result).toEqual({
      mediaType: "image/webp",
      bytes: Uint8Array.of(42).buffer,
    });
    expect(open.mock.calls).toEqual([
      [new URL(url)],
      [new URL(relative)],
      [new URL(cdn)],
    ]);
    expect(first.fetch).toHaveBeenCalledExactlyOnceWith(new URL(url));
    expect(second.fetch).toHaveBeenCalledExactlyOnceWith(new URL(relative));
    expect(final.fetch).toHaveBeenCalledExactlyOnceWith(new URL(cdn));
    expect(read).toHaveBeenCalledBefore(final.close);
    expect(final.close).toHaveBeenCalledOnce();
  });

  it.each([
    [null, "Missing attachment redirect location"],
    [" ", "Missing attachment redirect location"],
    ["http://[", "Invalid URL"],
  ])(
    "closes the redirect session when Location is invalid (%s)",
    async (location, message) => {
      const session = mockSession(
        new Response(null, {
          status: 302,
          headers: location == null ? {} : { Location: location },
        }),
      );
      open.mockResolvedValue(session);

      await expect(fetchRemoteAttachment(url, null)).rejects.toThrow(message);
      expect(open).toHaveBeenCalledOnce();
      expect(session.close).toHaveBeenCalledOnce();
    },
  );

  it.each([20, 21])(
    "enforces the redirect limit at %i responses",
    async (count) => {
      const redirect = mockSession(
        new Response(null, { status: 301, headers: { Location: "/asset" } }),
      );
      const final = mockSession(new Response(Uint8Array.of(42)));
      for (let i = 0; i < count; i++) open.mockResolvedValueOnce(redirect);
      open.mockResolvedValueOnce(final);

      const result = fetchRemoteAttachment(url, "image/png");
      if (count === 20) {
        await expect(result).resolves.toMatchObject({ mediaType: "image/png" });
        expect(final.close).toHaveBeenCalledOnce();
      } else {
        await expect(result).rejects.toThrow("Too many attachment redirects");
        expect(final.fetch).not.toHaveBeenCalled();
      }
      expect(open).toHaveBeenCalledTimes(21);
      expect(redirect.close).toHaveBeenCalledTimes(count);
    },
  );

  it("closes the first session and propagates denial of the next destination", async () => {
    const target = "https://cdn.example.test/policy-denied";
    const session = mockSession(
      new Response(null, { status: 302, headers: { Location: target } }),
    );
    open
      .mockResolvedValueOnce(session)
      .mockRejectedValueOnce(new Error("Denied"));

    await expect(fetchRemoteAttachment(url, null)).rejects.toThrow("Denied");
    expect(open).toHaveBeenLastCalledWith(new URL(target));
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("keeps the response MIME without reading an HTTP error body", async () => {
    const response = new Response("unavailable", {
      status: 404,
      headers: { "Content-Type": "text/plain" },
    });
    const read = vi.spyOn(response, "arrayBuffer");
    const session = mockSession(response);
    open.mockResolvedValue(session);

    await expect(fetchRemoteAttachment(url, "image/png")).resolves.toEqual({
      mediaType: "text/plain",
      bytes: null,
    });
    expect(read).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("skips a terminal response with no MIME", async () => {
    const session = mockSession(new Response(null));
    open.mockResolvedValue(session);

    await expect(fetchRemoteAttachment(url, null)).resolves.toBeNull();
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("keeps the declared MIME when reading the body fails", async () => {
    const response = new Response(Uint8Array.of(42));
    vi.spyOn(response, "arrayBuffer").mockRejectedValueOnce(
      new Error("Unreadable"),
    );
    const session = mockSession(response);
    open.mockResolvedValue(session);

    await expect(fetchRemoteAttachment(url, "image/png")).resolves.toEqual({
      mediaType: "image/png",
      bytes: null,
    });
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("closes a session whose request fails", async () => {
    const session = mockSession(new Response());
    session.fetch.mockRejectedValueOnce(new Error("Disconnected"));
    open.mockResolvedValue(session);

    await expect(fetchRemoteAttachment(url, null)).rejects.toThrow(
      "Disconnected",
    );
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("propagates cleanup failure after reading a terminal response", async () => {
    const session = mockSession(new Response(Uint8Array.of(42)));
    session.close.mockRejectedValueOnce(new Error("Close failed"));
    open.mockResolvedValue(session);

    await expect(fetchRemoteAttachment(url, "image/png")).rejects.toThrow(
      "Close failed",
    );
    expect(session.close).toHaveBeenCalledOnce();
  });
});
