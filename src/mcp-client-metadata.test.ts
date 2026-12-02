import { lookup, type LookupAddress, type LookupAllOptions } from "node:dns";
import { EventEmitter } from "node:events";
import { get, type RequestOptions } from "node:https";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import {
  loadMcpClientMetadata,
  parseMcpClientMetadataUrl,
} from "./mcp-client-metadata";

const clientId = "https://client.example/metadata.json";
const metadata = {
  client_id: clientId,
  client_name: "Test client",
  redirect_uris: ["http://127.0.0.1:49152/callback"],
  token_endpoint_auth_method: "none",
};
const signal = new AbortController().signal;

vi.mock("node:https", () => ({ get: vi.fn() }));
vi.mock("node:dns", () => ({ lookup: vi.fn() }));

function respond(
  statusCode: number,
  headers: Record<string, string>,
  body: string,
) {
  vi.mocked(get).mockImplementationOnce((_url, _options, onResponse) => {
    const events = new EventEmitter();
    const request = Object.assign(events, {
      destroy: (error: Error) => events.emit("error", error),
    });
    const response = Object.assign(new PassThrough(), { statusCode, headers });
    queueMicrotask(() => {
      onResponse?.(response as never);
      response.end(Buffer.from(body));
    });
    return request as never;
  });
}

describe("MCP client metadata", () => {
  it("passes only validated DNS answers to the connection lookup", async () => {
    respond(
      200,
      { "content-type": "application/json" },
      JSON.stringify(metadata),
    );
    await loadMcpClientMetadata(clientId, signal);
    const options = vi.mocked(get).mock.lastCall?.[1] as RequestOptions;
    const connectLookup = options.lookup!;
    const publicAddresses = [{ address: "8.8.8.8", family: 4 }];
    // The implementation always asks dns.lookup for its all-address form.
    type LookupAll = (
      host: string,
      options: LookupAllOptions,
      callback: (error: null, addresses: LookupAddress[]) => void,
    ) => void;
    const dnsLookup = vi.mocked(lookup as LookupAll);
    dnsLookup.mockImplementation((_host, _opts, callback) =>
      callback(null, publicAddresses),
    );
    const all = vi.fn();
    connectLookup("client.example", { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, publicAddresses);
    const single = vi.fn();
    connectLookup("client.example", { family: 4 }, single);
    expect(single).toHaveBeenCalledWith(null, "8.8.8.8", 4);

    publicAddresses.push({ address: "127.0.0.1", family: 4 });
    const blocked = vi.fn();
    connectLookup("client.example", { all: true }, blocked);
    expect(blocked).toHaveBeenCalledWith(expect.any(Error), "", 0);
    dnsLookup.mockReset();
  });

  it("reads a bounded JSON response on the default transport", async () => {
    respond(
      200,
      { "content-type": "application/json; charset=utf-8" },
      JSON.stringify(metadata),
    );
    expect(await loadMcpClientMetadata(clientId, signal)).toEqual({
      name: metadata.client_name,
      redirectUris: metadata.redirect_uris,
    });
  });

  it("rejects responses outside the metadata transport contract", async () => {
    const json = JSON.stringify(metadata);
    const type = { "content-type": "application/json" };
    const pad = (size: number) =>
      json + " ".repeat(size - Buffer.byteLength(json));
    respond(200, type, pad(32_768));
    expect(await loadMcpClientMetadata(clientId, signal)).not.toBeNull();
    for (const [status, headers, body] of [
      [302, { ...type, location: "https://other.example/metadata.json" }, json],
      [200, { "content-type": "text/html" }, json],
      [200, type, pad(32_769)],
    ] as const) {
      vi.mocked(get).mockClear();
      respond(status, headers, body);
      expect(await loadMcpClientMetadata(clientId, signal)).toBeNull();
      expect(get).toHaveBeenCalledTimes(1);
    }
  });

  it("checks the published identity and callback before accepting a client", async () => {
    const load = vi.fn(async () => metadata);
    expect(await loadMcpClientMetadata(clientId, signal, load)).toEqual({
      name: metadata.client_name,
      redirectUris: metadata.redirect_uris,
    });
    expect(load).toHaveBeenCalledWith(new URL(clientId), signal);
    for (const change of [
      { client_id: "https://other.example/metadata.json" },
      { client_name: "Test\0client" },
      { client_name: "Test\ud800client" },
      { redirect_uris: ["not a URL"] },
      { redirect_uris: ["https://client.example/call\0back"] },
      { token_endpoint_auth_method: "client_secret_basic" },
      { token_endpoint_auth_method: "private_key_jwt" },
      {
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_methods_supported: ["private_key_jwt"],
      },
      { token_endpoint_auth_methods_supported: ["private_key_jwt"] },
      { grant_types: ["client_credentials"] },
    ]) {
      expect(
        await loadMcpClientMetadata(clientId, signal, async () => ({
          ...metadata,
          ...change,
        })),
      ).toBeNull();
    }
  });

  it("accepts a public client that advertises a different preferred method", async () => {
    const chatGptClientId = "https://chatgpt.com/oauth/client.json";
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    respond(
      200,
      { "content-type": "application/json; charset=utf-8" },
      JSON.stringify({
        client_id: chatGptClientId,
        client_name: "ChatGPT",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    );
    expect(await loadMcpClientMetadata(chatGptClientId, signal)).toEqual({
      supportsRefresh: true,
      name: "ChatGPT",
      redirectUris: [redirectUri],
    });
  });

  it("accepts metadata with no authentication method or with explicit public support", async () => {
    const { token_endpoint_auth_method: _, ...document } = metadata;
    for (const options of [
      {},
      { token_endpoint_auth_methods_supported: ["none"] },
    ]) {
      expect(
        await loadMcpClientMetadata(clientId, signal, async () => ({
          ...document,
          ...options,
        })),
      ).not.toBeNull();
    }
  });

  it("does not fetch an identifier outside the supported URL policy", async () => {
    const load = vi.fn(async () => metadata);
    for (const value of [
      "http://client.example/metadata.json",
      "https://client.example/",
      "https://client.example/metadata.json#fragment",
      "https://127.0.0.1/metadata.json",
    ]) {
      expect(parseMcpClientMetadataUrl(value)).toBeNull();
      expect(await loadMcpClientMetadata(value, signal, load)).toBeNull();
    }
    expect(load).not.toHaveBeenCalled();
  });
});
