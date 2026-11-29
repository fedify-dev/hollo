import { get } from "node:https";
import { isIP } from "node:net";

import {
  type DocumentLoader,
  getRemoteDocument,
  preloadedContexts,
} from "@fedify/vocab-runtime";

import { lookupMcpPublicAddress } from "./mcp-public-address";

type Failure =
  | "destination"
  | "requests"
  | "timeout"
  | "size"
  | "aborted"
  | "transport"
  | "response";

export class McpRemoteLoadError extends Error {
  constructor(
    readonly reason: Failure,
    readonly status?: number,
    readonly responseUrl?: string,
  ) {
    super("Remote document unavailable.");
  }
}

const maxRequests = 32;
const maxDocumentBytes = 512 * 1024;
const maxTotalBytes = 2 * 1024 * 1024;
const timeMs = 6000;
const acceptActivityPub =
  'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams", text/html;q=0.5';

function parseDestination(value: string): URL {
  if (value.length > 2048 || !URL.canParse(value)) {
    throw new McpRemoteLoadError("destination");
  }
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    isIP(url.hostname) !== 0 ||
    url.hostname.startsWith("[") ||
    !url.hostname.includes(".") ||
    url.hostname.endsWith(".local")
  ) {
    throw new McpRemoteLoadError("destination");
  }
  return url;
}

type FetchDocument = (
  url: URL,
  accept: string,
  signal: AbortSignal,
  limit: number,
) => Promise<{ response: Response; bytes: number }>;

// Bounded buffering keeps Fedify's JSON-LD and alternate-link parsing within
// the same byte budget as the HTTP request. No cookie, signature or token is
// sent to a remote destination.
function fetchDocument(
  url: URL,
  accept: string,
  signal: AbortSignal,
  limit: number,
): ReturnType<FetchDocument> {
  return new Promise((resolve, reject) => {
    const request = get(
      url,
      {
        agent: false,
        lookup: lookupMcpPublicAddress,
        headers: { Accept: accept },
        signal,
      },
      (incoming) => {
        incoming.on("error", reject);
        const status = incoming.statusCode;
        if (status !== 200) {
          request.destroy();
          reject(new McpRemoteLoadError("response", status, url.href));
          return;
        }
        if (
          incoming.headers["content-encoding"] != null ||
          Number(incoming.headers["content-length"]) > limit
        ) {
          request.destroy();
          reject(new McpRemoteLoadError("size"));
          return;
        }
        let bytes = 0;
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > limit) {
            request.destroy();
            reject(new McpRemoteLoadError("size"));
          } else chunks.push(chunk);
        });
        incoming.on("end", () => {
          const headers = new Headers();
          for (const field of ["content-type", "link"]) {
            const value = incoming.headers[field];
            if (typeof value === "string") headers.set(field, value);
          }
          resolve({
            response: new Response(new Uint8Array(Buffer.concat(chunks)), {
              headers,
            }),
            bytes,
          });
        });
        incoming.on("aborted", () =>
          reject(new McpRemoteLoadError("transport")),
        );
      },
    );
    request.on("error", reject);
  });
}

export function createMcpRemoteLoader(
  signal: AbortSignal,
  requestDocument: FetchDocument = fetchDocument,
) {
  const deadline = AbortSignal.timeout(timeMs);
  const requestSignal = AbortSignal.any([deadline, signal]);
  let requests = 0;
  let remainingBytes = maxTotalBytes;
  // Reserve the byte budget one request at a time, including requests made by
  // JSON-LD/vocabulary accessors that load documents concurrently.
  let pending = Promise.resolve();

  const load = async (
    value: string,
    accept: string,
    callerSignal?: AbortSignal,
  ) => {
    const url = parseDestination(value);
    const previous = pending;
    let release: () => void = () => {};
    pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      if (deadline.aborted) throw new McpRemoteLoadError("timeout");
      if (signal.aborted || callerSignal?.aborted)
        throw new McpRemoteLoadError("aborted");
      if (requests >= maxRequests) throw new McpRemoteLoadError("requests");
      if (remainingBytes <= 0) throw new McpRemoteLoadError("size");
      requests++;
      const limit = Math.min(maxDocumentBytes, remainingBytes);
      const attemptSignal =
        callerSignal == null
          ? requestSignal
          : AbortSignal.any([requestSignal, callerSignal]);
      try {
        const loaded = await requestDocument(url, accept, attemptSignal, limit);
        remainingBytes -= loaded.bytes;
        return loaded.response;
      } catch (error) {
        // A cancelled transfer can also have consumed bytes before it failed.
        remainingBytes -= limit;
        if (deadline.aborted) throw new McpRemoteLoadError("timeout");
        if (signal.aborted || callerSignal?.aborted)
          throw new McpRemoteLoadError("aborted");
        if (error instanceof McpRemoteLoadError) throw error;
        throw new McpRemoteLoadError("transport");
      }
    } finally {
      release();
    }
  };

  const loadAlternateChain = async (
    value: string,
    options: Parameters<DocumentLoader>[1],
    seen: Set<string>,
  ): ReturnType<DocumentLoader> => {
    const key = parseDestination(value);
    key.hash = "";
    if (seen.has(key.href)) throw new McpRemoteLoadError("response");
    seen.add(key.href);
    const response = await load(value, acceptActivityPub, options?.signal);
    try {
      return await getRemoteDocument(
        value,
        response,
        async (alternate) => {
          if (new URL(alternate).origin !== new URL(value).origin) {
            throw new McpRemoteLoadError("destination");
          }
          return await loadAlternateChain(alternate, options, seen);
        },
        options,
      );
    } catch (error) {
      if (error instanceof McpRemoteLoadError) throw error;
      throw new McpRemoteLoadError("response");
    }
  };
  const documentLoader: DocumentLoader = (value, options) =>
    loadAlternateChain(value, options, new Set());
  const contextLoader: DocumentLoader = async (url, options) =>
    Object.hasOwn(preloadedContexts, url)
      ? { contextUrl: null, document: preloadedContexts[url], documentUrl: url }
      : await documentLoader(url, options);

  return {
    signal: requestSignal,
    documentLoader,
    contextLoader,
    async webFinger(handle: string) {
      if (!/^@?[^@\s/]+@[a-z0-9.-]+$/i.test(handle) || handle.length > 320) {
        throw new McpRemoteLoadError("destination");
      }
      const acct = handle.replace(/^@/, "");
      const host = acct.slice(acct.lastIndexOf("@") + 1).toLowerCase();
      const target = new URL(`https://${host}/.well-known/webfinger`);
      target.searchParams.set("resource", `acct:${acct}`);
      const response = await load(
        target.href,
        "application/jrd+json, application/json",
      );
      const type = response.headers
        .get("content-type")
        ?.split(";")[0]
        .trim()
        .toLowerCase();
      if (type !== "application/jrd+json" && type !== "application/json") {
        throw new McpRemoteLoadError("response");
      }
      try {
        return (await response.json()) as unknown;
      } catch {
        throw new McpRemoteLoadError("response");
      }
    },
  };
}
