import { and, eq, inArray, notExists, or } from "drizzle-orm";

import { db, type DatabaseLike } from "./db";
import { FEDIFY_ORIGIN } from "./env";
import { extractText } from "./html";
import type { McpPostPermissions } from "./mcp-permissions";
import {
  beginMcpPostObservation,
  fenceMcpPostCheck,
  finishMcpPostCheck,
  isMcpPostVisible,
  lockMcpPostCheck,
  type McpPostCheck,
  recordMcpPostObservation,
} from "./mcp-post-observations";
import { createMcpLocalReads } from "./mcp-read";
import { observeMcpRemoteActor } from "./mcp-remote-actor";
import { createMcpRemoteLoader } from "./mcp-remote-loader";
import { observeMcpRemotePost } from "./mcp-remote-post";
import {
  McpRemoteStoreConflict,
  prepareMcpRemoteAccount,
  prepareMcpRemotePost,
  projectMcpRemoteAccount,
  saveMcpRemoteAccount,
  saveMcpRemotePost,
} from "./mcp-remote-store";
import {
  McpRemoteWriteUnauthorized,
  writePreparedMcpRemote,
} from "./mcp-remote-write";
import { accountOwners, posts } from "./schema";
import type { Uuid } from "./uuid";

export type McpReadContext = {
  owner: Uuid;
  postPermissions?: McpPostPermissions;
  local: URL;
  signal: AbortSignal;
  authorize: (database: DatabaseLike) => Promise<boolean>;
};

export function mcpRemoteUrl(value: string, local: URL) {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hostname === local.hostname ||
    url.origin === FEDIFY_ORIGIN?.webOrigin ||
    url.hostname === FEDIFY_ORIGIN?.handleHost
  )
    return null;
  return url;
}

function remoteAccountIdentifier(value: string, local: URL) {
  if (URL.canParse(value)) return mcpRemoteUrl(value, local)?.href ?? null;
  const host = value.slice(value.lastIndexOf("@") + 1).toLowerCase();
  if (host === local.hostname || host === FEDIFY_ORIGIN?.handleHost)
    return null;
  return value;
}

function matchesLookupOrigin(identifier: string, iri: string) {
  if (identifier === iri || !URL.canParse(identifier)) return true;
  return (
    URL.canParse(iri) && new URL(identifier).origin === new URL(iri).origin
  );
}

export async function checkMcpReadAccess(context: McpReadContext) {
  context.signal.throwIfAborted();
  if (!(await context.authorize(db))) throw new McpRemoteWriteUnauthorized();
  context.signal.throwIfAborted();
}

export async function hasStoredMcpProtectedPost(url: string) {
  const [match] = await db
    .select({ id: posts.id })
    .from(posts)
    .where(
      and(
        inArray(posts.visibility, ["private", "direct"]),
        or(eq(posts.iri, url), eq(posts.url, url)),
      ),
    )
    .limit(1);
  return match != null;
}

export async function suppressStoredMcpPost(
  context: McpReadContext,
  iri: string,
  startedAt: string,
  check?: McpPostCheck,
) {
  // Once the origin has supplied decisive evidence, commit it within the
  // write deadline even if the separate remote-fetch budget has ended.
  const persist = () =>
    writePreparedMcpRemote(context.signal, context.authorize, async (tx) => {
      if (check != null && !(await lockMcpPostCheck(check, tx))) return;
      const [stored] = await tx
        .select({ id: posts.id })
        .from(posts)
        .where(
          and(
            eq(posts.iri, iri),
            inArray(posts.visibility, ["public", "unlisted"]),
            notExists(
              tx
                .select({ id: accountOwners.id })
                .from(accountOwners)
                .where(eq(accountOwners.id, posts.accountId)),
            ),
          ),
        )
        .limit(1)
        .for("share");
      if (stored != null) {
        await recordMcpPostObservation(iri, startedAt, true, tx);
      }
      if (check != null) await finishMcpPostCheck(check, tx);
    });
  try {
    await persist();
  } catch (error) {
    if (check == null || error instanceof McpRemoteWriteUnauthorized)
      throw error;
    context.signal.throwIfAborted();
    // The committed fence stays in place if this bounded retry also fails.
    await persist();
  }
}

export async function observeMcpStoredPost(
  context: McpReadContext,
  loader: Parameters<typeof observeMcpRemotePost>[0],
  iri: string,
  canonicalIri: string | undefined,
  startedAt: string,
) {
  const check =
    canonicalIri !== iri
      ? null
      : await writePreparedMcpRemote(context.signal, context.authorize, (tx) =>
          fenceMcpPostCheck(iri, startedAt, tx),
        );
  if (check === false)
    return { observed: { kind: "unverified" } as const, check: null };
  const observed = await observeMcpRemotePost(loader, iri, canonicalIri);
  return { observed, check };
}

export async function releaseMcpPostCheck(
  context: McpReadContext,
  check: McpPostCheck | null,
) {
  // An inconclusive lookup must not remove a fence left by an earlier check.
  if (check == null || check.inherited) return;
  await writePreparedMcpRemote(context.signal, context.authorize, (tx) =>
    finishMcpPostCheck(check, tx),
  );
}

export function createMcpDirectReads(makeLoader = createMcpRemoteLoader) {
  const localReads = createMcpLocalReads(isMcpPostVisible);
  return {
    async getAccount(
      context: McpReadContext,
      identifier: string,
      refresh = false,
    ) {
      await checkMcpReadAccess(context);
      const match = await localReads.getAccount(context.owner, identifier);
      const cached =
        match != null && matchesLookupOrigin(identifier, match.iri)
          ? match
          : null;
      const target = remoteAccountIdentifier(
        cached?.iri ?? identifier,
        context.local,
      );
      if ((cached != null && !refresh) || target == null) {
        await checkMcpReadAccess(context);
        return cached;
      }
      const loader = makeLoader(context.signal);
      const observed = await observeMcpRemoteActor(loader, target, cached?.iri);
      await checkMcpReadAccess(context);
      if (
        observed?.actor.id == null ||
        mcpRemoteUrl(observed.actor.id.href, context.local) == null
      )
        return null;
      const iri = observed.actor.id.href;
      const prepared = prepareMcpRemoteAccount(
        context.local,
        observed.actor,
        observed.handle,
      );
      if (prepared != null) {
        try {
          await writePreparedMcpRemote(loader.signal, context.authorize, (tx) =>
            saveMcpRemoteAccount(tx, prepared),
          );
        } catch (error) {
          if (!(error instanceof McpRemoteStoreConflict)) throw error;
          return null;
        }
      }
      const visible = await localReads.getAccount(context.owner, iri);
      if (
        visible == null &&
        prepared == null &&
        cached == null &&
        !URL.canParse(target)
      ) {
        const projected = projectMcpRemoteAccount(
          context.local,
          observed.actor,
          observed.handle,
        );
        if (projected == null) return null;
        const canonicalHandle = `@${observed.actor.preferredUsername}@${projected.instanceHost}`;
        const existing = await db.query.accounts.findFirst({
          columns: { id: true },
          where: {
            OR: [
              { iri: { eq: iri } },
              { handle: { in: [projected.handle, canonicalHandle] } },
            ],
          },
        });
        if (existing != null) return null;
        const bio = await extractText(projected.bioHtml ?? null);
        await checkMcpReadAccess(context);
        return {
          id: `iri:${iri}` as const,
          iri,
          handle: projected.handle,
          name: projected.name,
          url: projected.url ?? iri,
          bio,
        };
      }
      if (visible?.iri !== iri || (cached != null && cached.id !== visible.id))
        return null;
      if (prepared == null) {
        await checkMcpReadAccess(context);
        return refresh ? null : visible;
      }
      const result = {
        ...visible,
        name: observed.actor.name?.toString().trim()
          ? prepared.name
          : visible.name,
        url: prepared.url ?? iri,
        bio: await extractText(prepared.bioHtml ?? null),
      };
      await checkMcpReadAccess(context);
      return result;
    },

    async getPost(
      context: McpReadContext,
      identifier: string,
      refresh = false,
    ) {
      await checkMcpReadAccess(context);
      if (
        context.postPermissions?.followers ||
        context.postPermissions?.direct
      ) {
        const protectedPost = await createMcpLocalReads(
          isMcpPostVisible,
          undefined,
          context.postPermissions,
        ).getPost(context.owner, identifier);
        if (
          protectedPost != null &&
          (protectedPost.visibility === "private" ||
            protectedPost.visibility === "direct") &&
          matchesLookupOrigin(identifier, protectedPost.iri)
        ) {
          await checkMcpReadAccess(context);
          return { post: protectedPost, stale: false };
        }
      }
      const match = await localReads.getPost(context.owner, identifier);
      const cached =
        match != null && matchesLookupOrigin(identifier, match.iri)
          ? match
          : null;
      const target = mcpRemoteUrl(cached?.iri ?? identifier, context.local);
      if ((cached != null && !refresh) || target == null) {
        await checkMcpReadAccess(context);
        return cached == null ? null : { post: cached, stale: false };
      }

      // Resolve the exact stored IRI independently of read visibility. This
      // lets canonical loss be recorded without returning a hidden row, and
      // neither a hidden match nor a miss changes the remote request URL.
      if (await hasStoredMcpProtectedPost(target.href)) return null;
      const canonicalIri =
        cached?.iri ??
        (
          await db.query.posts.findFirst({
            columns: { iri: true },
            where: { iri: { eq: target.href } },
          })
        )?.iri;
      const startedAt = await beginMcpPostObservation();
      const loader = makeLoader(context.signal);
      let { observed, check } = await observeMcpStoredPost(
        context,
        loader,
        target.href,
        canonicalIri,
        startedAt,
      );
      await checkMcpReadAccess(context);
      if (observed.kind === "temporary" && cached != null) {
        await releaseMcpPostCheck(context, check);
        const current = await localReads.getPost(context.owner, cached.iri);
        await checkMcpReadAccess(context);
        return current?.id === cached.id
          ? { post: current, stale: true }
          : null;
      }
      if (observed.kind === "non_public" && canonicalIri != null) {
        await suppressStoredMcpPost(
          context,
          canonicalIri,
          startedAt,
          check ?? undefined,
        );
        return null;
      }
      if (observed.kind !== "public" || observed.object.id == null) {
        await releaseMcpPostCheck(context, check);
        return null;
      }
      const iri = observed.object.id.href;
      // A display URL can discover an IRI, but cannot restore exposure.
      if (iri !== target.href) {
        if (mcpRemoteUrl(iri, context.local) == null) return null;
        if (await hasStoredMcpProtectedPost(iri)) return null;
        ({ observed, check } = await observeMcpStoredPost(
          context,
          loader,
          iri,
          iri,
          startedAt,
        ));
        await checkMcpReadAccess(context);
        if (observed.kind === "non_public") {
          await suppressStoredMcpPost(
            context,
            iri,
            startedAt,
            check ?? undefined,
          );
          return null;
        }
        if (observed.kind !== "public") {
          await releaseMcpPostCheck(context, check);
          return null;
        }
      }
      const attribution = observed.object.attributionId;
      if (
        attribution == null ||
        attribution.origin !== new URL(iri).origin ||
        mcpRemoteUrl(attribution.href, context.local) == null
      ) {
        await releaseMcpPostCheck(context, check);
        return null;
      }
      const author = await observeMcpRemoteActor(
        loader,
        attribution.href,
        attribution.href,
      );
      await checkMcpReadAccess(context);
      if (author == null) {
        await releaseMcpPostCheck(context, check);
        return null;
      }
      const prepared = prepareMcpRemotePost(
        context.local,
        observed.object,
        author.actor,
        author.handle,
        // Persistence checks the exact stored Question even when suppression
        // hid it from the cached lookup. It never inserts a new Question.
        refresh,
      );
      const published = prepared?.post.published;
      if (
        prepared == null ||
        published == null ||
        +published > Date.now() + 5 * 60_000
      ) {
        await releaseMcpPostCheck(context, check);
        return null;
      }
      let stored: { id: Uuid };
      try {
        stored = await writePreparedMcpRemote(
          loader.signal,
          context.authorize,
          async (tx) => {
            if (check != null && !(await lockMcpPostCheck(check, tx))) {
              throw new McpRemoteStoreConflict();
            }
            const saved = await saveMcpRemotePost(
              tx,
              prepared,
              startedAt,
              check?.inherited,
            );
            if (check != null) await finishMcpPostCheck(check, tx);
            return saved;
          },
        );
      } catch (error) {
        if (!(error instanceof McpRemoteWriteUnauthorized))
          await releaseMcpPostCheck(context, check);
        if (!(error instanceof McpRemoteStoreConflict)) throw error;
        return null;
      }
      const visible = await localReads.getPost(context.owner, iri);
      if (visible?.id !== stored.id) return null;
      const post = {
        ...visible,
        url: prepared.post.url ?? iri,
        title: prepared.post.name ?? null,
        summary: prepared.post.summary ?? null,
        published,
        text: await extractText(prepared.post.contentHtml ?? null),
      };
      await checkMcpReadAccess(context);
      return { post, stale: false };
    },
  };
}
