import * as vocab from "@fedify/vocab";

import { type ASPost, isPost } from "./federation/post";
import {
  type createMcpRemoteLoader,
  McpRemoteLoadError,
} from "./mcp-remote-loader";

type Loader = Pick<
  ReturnType<typeof createMcpRemoteLoader>,
  "signal" | "documentLoader" | "contextLoader"
>;

export type McpRemotePost =
  | { kind: "public"; object: ASPost }
  | { kind: "non_public" }
  | { kind: "temporary" }
  | { kind: "unverified" };

export function getMcpOpenVisibility(
  post: Pick<vocab.Object, "toIds" | "ccIds">,
) {
  const isPublic = (recipient: URL) =>
    recipient.href === vocab.PUBLIC_COLLECTION.href;
  if (post.toIds.some(isPublic)) return "public";
  if (post.ccIds.some(isPublic)) return "unlisted";
  return null;
}

// A display URL may discover a public post, but only the known canonical
// URL may supply negative or temporary evidence about a stored copy.
export async function observeMcpRemotePost(
  loader: Loader,
  url: string,
  canonicalIri?: string,
): Promise<McpRemotePost> {
  const requested = URL.canParse(url) ? new URL(url) : null;
  if (requested?.protocol !== "https:" || loader.signal.aborted) {
    return { kind: "unverified" };
  }
  const direct =
    canonicalIri == null
      ? false
      : requested.href === canonicalIri && requested.hash === "";
  let document: Awaited<ReturnType<Loader["documentLoader"]>>;
  try {
    document = await loader.documentLoader(requested.href);
  } catch (error) {
    if (
      !loader.signal.aborted &&
      direct &&
      error instanceof McpRemoteLoadError &&
      error.reason === "response" &&
      error.responseUrl === requested.href
    ) {
      if (error.status === 410) return { kind: "non_public" };
      if (
        error.status === 429 ||
        error.status === 500 ||
        error.status === 502 ||
        error.status === 503 ||
        error.status === 504
      )
        return { kind: "temporary" };
    }
    // In particular, anonymous 401/403/404 do not distinguish gone or private
    // objects from servers that require a signed fetch for public objects.
    return { kind: "unverified" };
  }

  try {
    const documentUrl = new URL(document.documentUrl);
    const object = await vocab.Object.fromJsonLd(document.document, {
      documentLoader: loader.documentLoader,
      contextLoader: loader.contextLoader,
    });
    if (
      loader.signal.aborted ||
      documentUrl.origin !== requested.origin ||
      object.id?.origin !== documentUrl.origin ||
      (canonicalIri != null && object.id.href !== canonicalIri)
    )
      return { kind: "unverified" };

    if (object instanceof vocab.Tombstone) {
      return { kind: direct ? "non_public" : "unverified" };
    }
    if (!isPost(object) || object.attributionId == null) {
      return { kind: "unverified" };
    }
    if (getMcpOpenVisibility(object) != null) {
      return { kind: "public", object };
    }
    return {
      kind:
        direct && (object.toIds.length > 0 || object.ccIds.length > 0)
          ? "non_public"
          : "unverified",
    };
  } catch {
    return { kind: "unverified" };
  }
}
