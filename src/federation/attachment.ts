import mime from "mime";

const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function fetchRemoteAttachment(
  input: string,
  declaredMediaType: string | null,
  download = true,
) {
  if (!download) {
    if (declaredMediaType != null) {
      return { mediaType: declaredMediaType, bytes: null };
    }
    const getMediaType = async (response: Response) => {
      const mediaType = response.ok
        ? response.headers.get("Content-Type")
        : null;
      await response.body?.cancel().catch(() => {});
      return mediaType;
    };
    const mediaType =
      (await withAttachmentResponse(input, getMediaType, { method: "HEAD" })) ??
      (await withAttachmentResponse(input, getMediaType, {
        headers: { Range: "bytes=0-0" },
      })) ??
      mime.getType(new URL(input).pathname);
    return mediaType == null ? null : { mediaType, bytes: null };
  }
  return await withAttachmentResponse(input, async (response) => {
    const mediaType = response.headers.get("Content-Type") ?? declaredMediaType;
    if (mediaType == null) return null;
    const bytes = response.ok
      ? await response.arrayBuffer().catch(() => null)
      : null;
    return { mediaType, bytes };
  });
}

async function withAttachmentResponse<T>(
  input: string,
  read: (response: Response) => Promise<T>,
  init?: RequestInit,
): Promise<T> {
  // This internal API is pinned in package.json and validates and pins the
  // actual connection on Node. Its sessions never follow redirects.
  const { openPublicFetch } = await import("@fedify/vocab-runtime/internal");
  let url = new URL(input);
  for (let redirects = 0; ; redirects++) {
    const session = await openPublicFetch(url);
    try {
      const response =
        init == null
          ? await session.fetch(url)
          : await session.fetch(url, init);
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("Location");
        if (location == null || location.trim() === "") {
          throw new Error("Missing attachment redirect location");
        }
        if (redirects >= MAX_REDIRECTS) {
          throw new Error("Too many attachment redirects");
        }
        url = new URL(location, url);
        continue;
      }
      return await read(response);
    } finally {
      await session.close();
    }
  }
}
