const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function fetchRemoteAttachment(
  input: string,
  declaredMediaType: string | null,
) {
  // This internal API is pinned in package.json and validates and pins the
  // actual connection on Node. Its sessions never follow redirects.
  const { openPublicFetch } = await import("@fedify/vocab-runtime/internal");
  let url = new URL(input);
  for (let redirects = 0; ; redirects++) {
    const session = await openPublicFetch(url);
    try {
      const response = await session.fetch(url);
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
      const mediaType =
        response.headers.get("Content-Type") ?? declaredMediaType;
      if (mediaType == null) return null;
      const bytes = response.ok
        ? await response.arrayBuffer().catch(() => null)
        : null;
      return { mediaType, bytes };
    } finally {
      await session.close();
    }
  }
}
