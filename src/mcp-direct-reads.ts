import { db, type DatabaseLike } from "./db";
import { FEDIFY_ORIGIN } from "./env";
import { extractText } from "./html";
import {
  beginMcpPostObservation,
  isMcpPostVisible,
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
  saveMcpRemoteAccount,
  saveMcpRemotePost,
} from "./mcp-remote-store";
import {
  McpRemoteWriteUnauthorized,
  writePreparedMcpRemote,
} from "./mcp-remote-write";
import type { Uuid } from "./uuid";

export type McpReadContext = {
  owner: Uuid;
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

export async function suppressStoredMcpPost(
  context: McpReadContext,
  iri: string,
  startedAt: string,
) {
  // Once the origin has supplied decisive evidence, commit it within the
  // write deadline even if the separate remote-fetch budget has ended.
  await writePreparedMcpRemote(
    context.signal,
    context.authorize,
    async (tx) => {
      const stored = await tx.query.posts.findFirst({
        columns: { id: true },
        where: { iri: { eq: iri } },
        with: {
          account: {
            columns: { id: true },
            with: { owner: { columns: { id: true } } },
          },
        },
      });
      if (stored != null && stored.account.owner == null) {
        await recordMcpPostObservation(iri, startedAt, true, tx);
      }
    },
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
      if (visible == null || (cached != null && cached.id !== visible.id))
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
      let observed = await observeMcpRemotePost(
        loader,
        target.href,
        canonicalIri,
      );
      await checkMcpReadAccess(context);
      if (observed.kind === "temporary" && cached != null) {
        const current = await localReads.getPost(context.owner, cached.iri);
        await checkMcpReadAccess(context);
        return current?.id === cached.id
          ? { post: current, stale: true }
          : null;
      }
      if (observed.kind === "non_public" && canonicalIri != null) {
        await suppressStoredMcpPost(context, canonicalIri, startedAt);
        return null;
      }
      if (observed.kind !== "public" || observed.object.id == null) return null;
      const iri = observed.object.id.href;
      // A display URL can discover an IRI, but cannot restore exposure.
      if (iri !== target.href) {
        if (mcpRemoteUrl(iri, context.local) == null) return null;
        observed = await observeMcpRemotePost(loader, iri, iri);
        await checkMcpReadAccess(context);
        if (observed.kind === "non_public") {
          await suppressStoredMcpPost(context, iri, startedAt);
        }
        if (observed.kind !== "public") return null;
      }
      const attribution = observed.object.attributionId;
      if (
        attribution == null ||
        attribution.origin !== new URL(iri).origin ||
        mcpRemoteUrl(attribution.href, context.local) == null
      )
        return null;
      const author = await observeMcpRemoteActor(
        loader,
        attribution.href,
        attribution.href,
      );
      await checkMcpReadAccess(context);
      if (author == null) return null;
      const prepared = prepareMcpRemotePost(
        context.local,
        observed.object,
        author.actor,
        author.handle,
      );
      const published = prepared?.post.published;
      if (
        prepared == null ||
        published == null ||
        +published > Date.now() + 5 * 60_000
      ) {
        return null;
      }
      let stored: { id: Uuid };
      try {
        stored = await writePreparedMcpRemote(
          loader.signal,
          context.authorize,
          async (tx) => {
            const row = await saveMcpRemotePost(tx, prepared);
            await recordMcpPostObservation(iri, startedAt, false, tx);
            return row;
          },
        );
      } catch (error) {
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
