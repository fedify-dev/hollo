import * as vocab from "@fedify/vocab";

import { db } from "./db";
import { extractText } from "./html";
import {
  checkMcpReadAccess,
  hasStoredMcpProtectedPost,
  type McpReadContext,
  mcpRemoteUrl,
  observeMcpStoredPost,
  releaseMcpPostCheck,
  suppressStoredMcpPost,
} from "./mcp-direct-reads";
import {
  beginMcpPostObservation,
  isMcpPostVisible,
} from "./mcp-post-observations";
import { createMcpLocalReads, McpReadError } from "./mcp-read";
import { observeMcpRemoteActor } from "./mcp-remote-actor";
import { createMcpRemoteLoader, McpRemoteLoadError } from "./mcp-remote-loader";
import {
  McpRemoteStoreConflict,
  prepareMcpRemotePost,
  saveMcpRemotePost,
} from "./mcp-remote-store";
import {
  McpRemoteWriteUnauthorized,
  writePreparedMcpRemote,
} from "./mcp-remote-write";

const limitPosts = 12;
const limitPages = 8;
const limitDepth = 4;
type Reason = "limit" | "remote_unavailable" | "storage_failed";
type Prepared = NonNullable<ReturnType<typeof prepareMcpRemotePost>>;
type RemoteNode = {
  iri: string;
  prepared: Prepared;
  saved: boolean;
  repairLink: boolean;
};

export function createMcpThreadReads(makeLoader = createMcpRemoteLoader) {
  const reads = createMcpLocalReads(isMcpPostVisible);
  type LocalThread = NonNullable<Awaited<ReturnType<typeof reads.getThread>>>;
  async function canonical<T>(
    iri: string,
    read: () => Promise<T | null>,
    identity: (value: T) => string,
  ): Promise<T | null> {
    try {
      const value = await read();
      return value != null && identity(value) === iri ? value : null;
    } catch (error) {
      // Only the user-facing lookup may resolve a display alias. An exact
      // row could disappear between checking for it and reading its graph.
      if (error instanceof McpReadError) return null;
      throw error;
    }
  }
  const storedThread = (
    thread: LocalThread,
    status: "finished" | "partial",
    reasons: Reason[],
  ) => {
    const stored = (item: LocalThread["post"]) => ({ ...item, stored: true });
    return {
      ...thread,
      post: stored(thread.post),
      ancestors: thread.ancestors.map(stored),
      replies: thread.replies.map(stored),
      backfill: { status, reasons },
    };
  };

  return async function getThread(
    context: McpReadContext,
    identifier: string,
    backfill = false,
  ) {
    await checkMcpReadAccess(context);
    const localReads =
      context.postPermissions?.followers || context.postPermissions?.direct
        ? createMcpLocalReads(
            isMcpPostVisible,
            undefined,
            context.postPermissions,
          )
        : reads;
    let baseline = await localReads.getThread(context.owner, identifier);
    const protectedRoot =
      baseline?.post.visibility === "private" ||
      baseline?.post.visibility === "direct";
    if (
      baseline != null &&
      URL.canParse(identifier) &&
      new URL(identifier).origin !== new URL(baseline.post.iri).origin
    ) {
      baseline = null;
    }
    if (!backfill || protectedRoot) {
      await checkMcpReadAccess(context);
      return baseline == null
        ? null
        : {
            ...baseline,
            backfill: backfill
              ? { status: "partial" as const, reasons: ["local_only" as const] }
              : { status: "not_requested" as const, reasons: [] },
          };
    }

    const target = mcpRemoteUrl(
      baseline?.post.iri ?? identifier,
      context.local,
    );
    if (target == null) {
      await checkMcpReadAccess(context);
      return baseline == null ? null : storedThread(baseline, "finished", []);
    }
    if (await hasStoredMcpProtectedPost(target.href)) return null;

    const reasons = new Set<Reason>();
    const loader = makeLoader(context.signal);
    let budgetFailures = 0;
    const capture = (error: unknown) => {
      if (
        error instanceof McpRemoteLoadError &&
        (error.reason === "requests" ||
          error.reason === "size" ||
          error.reason === "timeout")
      ) {
        budgetFailures++;
        reasons.add("limit");
      } else {
        reasons.add("remote_unavailable");
      }
    };
    const track: typeof loader.documentLoader = (url, options) =>
      loader.documentLoader(url, options).catch((error) => {
        // A canonical HTTP 410 is evaluated by the object reader, not a
        // transport interruption of the traversal.
        if (!(error instanceof McpRemoteLoadError && error.status === 410))
          capture(error);
        throw error;
      });
    const bounded = {
      ...loader,
      documentLoader: track,
      contextLoader: ((url, options) =>
        loader.contextLoader(url, options).catch((error) => {
          capture(error);
          throw error;
        })) satisfies typeof loader.contextLoader,
      webFinger: (handle: string) =>
        loader.webFinger(handle).catch((error) => {
          capture(error);
          throw error;
        }),
    };

    const startedAt = await beginMcpPostObservation();
    const excluded = new Set<string>();

    const readPost = async (iri: string, discover = false) => {
      await checkMcpReadAccess(context);
      if (loader.signal.aborted) {
        reasons.add("limit");
        return null;
      }
      if (mcpRemoteUrl(iri, context.local) == null) return null;
      if (await hasStoredMcpProtectedPost(iri)) return null;
      const previousFailures = budgetFailures;
      let result;
      try {
        result = await observeMcpStoredPost(
          context,
          bounded,
          iri,
          discover ? undefined : iri,
          startedAt,
        );
      } catch (error) {
        if (error instanceof McpRemoteWriteUnauthorized) throw error;
        context.signal.throwIfAborted();
        reasons.add("storage_failed");
        return null;
      }
      const { observed: observation, check } = result;
      await checkMcpReadAccess(context);
      if (observation.kind === "non_public") {
        excluded.add(iri);
        try {
          await suppressStoredMcpPost(
            context,
            iri,
            startedAt,
            check ?? undefined,
          );
        } catch (error) {
          if (error instanceof McpRemoteWriteUnauthorized) throw error;
          context.signal.throwIfAborted();
          reasons.add("storage_failed");
        }
        return null;
      }
      try {
        await releaseMcpPostCheck(context, check);
      } catch (error) {
        if (error instanceof McpRemoteWriteUnauthorized) throw error;
        context.signal.throwIfAborted();
        reasons.add("storage_failed");
        return null;
      }
      if (check?.inherited) {
        reasons.add("storage_failed");
        return null;
      }
      if (observation.kind !== "public") {
        reasons.add(
          loader.signal.aborted || budgetFailures !== previousFailures
            ? "limit"
            : "remote_unavailable",
        );
        return null;
      }
      return observation.object;
    };

    const inputIri = target.href;
    const hasStoredIri = async (iri: string) =>
      (await db.query.posts.findFirst({
        columns: { iri: true },
        where: { iri: { eq: iri } },
      })) != null;
    const known = baseline != null || (await hasStoredIri(inputIri));
    let root = await readPost(inputIri, !known);
    const rootIri = root?.id?.href ?? inputIri;
    if (rootIri !== inputIri) root = await readPost(rootIri);
    const latest = async () => {
      if (excluded.has(rootIri)) return null;
      const current = !(await hasStoredIri(rootIri))
        ? null
        : await canonical(
            rootIri,
            () => localReads.getThread(context.owner, rootIri),
            (thread) => thread.post.iri,
          );
      await checkMcpReadAccess(context);
      if (
        current?.post.visibility === "private" ||
        current?.post.visibility === "direct"
      )
        return null;
      if (current == null || excluded.size === 0) return current;
      // Do not use a cached node or pass through it just because a confirmed
      // suppression could not be written during this call.
      const ancestors = [];
      for (const ancestor of current.ancestors.toReversed()) {
        if (excluded.has(ancestor.iri)) break;
        ancestors.unshift(ancestor);
      }
      const reachable = new Set([current.post.id]);
      const replies = current.replies.filter((reply) => {
        if (
          excluded.has(reply.iri) ||
          reply.reply_to == null ||
          !reachable.has(reply.reply_to)
        ) {
          return false;
        }
        reachable.add(reply.id);
        return true;
      });
      const visibleIds = new Set([
        ...reachable,
        ...ancestors.map(({ id }) => id),
      ]);
      const project = <T extends typeof current.post>(item: T): T =>
        item.reply_to != null && !visibleIds.has(item.reply_to)
          ? { ...item, reply_to: null }
          : item;
      return {
        ...current,
        post: project(current.post),
        ancestors: ancestors.map(project),
        replies: replies.map(project),
      };
    };
    if (root == null) {
      if (baseline == null) return null;
      const current = await latest();
      return current == null
        ? null
        : storedThread(current, "partial", [...reasons]);
    }

    const actorCache = new Map<
      string,
      Awaited<ReturnType<typeof observeMcpRemoteActor>>
    >();
    async function eligibility(prepared: Prepared) {
      const iri = prepared.post.iri;
      const stored = await db.query.posts.findFirst({
        columns: { id: true, type: true, replyTargetId: true },
        where: { iri: { eq: iri } },
        with: { account: { columns: { iri: true } } },
      });
      if (stored != null) {
        const current = await canonical(
          iri,
          () => reads.getPost(context.owner, iri),
          (post) => post.iri,
        );
        if (current?.id !== stored.id) return false;
        if (
          stored.type !== prepared.post.type ||
          stored.account.iri !== prepared.account.iri
        ) {
          reasons.add("remote_unavailable");
          excluded.add(iri);
          return false;
        }
        return {
          post: current,
          repairLink:
            stored.replyTargetId == null && prepared.parentIri != null,
        };
      }
      const observation = await db.query.mcpPostObservations.findFirst({
        columns: { suppressed: true },
        where: { iri: { eq: iri } },
      });
      if (observation?.suppressed) return false;
      const account = await db.query.accounts.findFirst({
        columns: { id: true, iri: true },
        where: { iri: { eq: prepared.account.iri } },
      });
      const visible = (identifier: string) =>
        reads.getAccount(context.owner, identifier);
      if (account != null) {
        return (
          await canonical(
            prepared.account.iri,
            () => visible(prepared.account.iri),
            (actor) => actor.iri,
          )
        )?.id === account.id
          ? null
          : false;
      }
      const conflict = await db.query.accounts.findFirst({
        columns: { id: true },
        where: { handle: { eq: prepared.account.handle } },
      });
      if (conflict == null) return null;
      if ((await visible(prepared.account.handle))?.id === conflict.id) {
        reasons.add("remote_unavailable");
      }
      return false;
    }

    async function prepare(object: vocab.Object) {
      const id = object.id;
      const attribution = object.attributionId;
      if (
        id == null ||
        attribution == null ||
        attribution.origin !== id.origin ||
        mcpRemoteUrl(attribution.href, context.local) == null
      ) {
        reasons.add("remote_unavailable");
        return null;
      }
      if (!actorCache.has(attribution.href)) {
        const previousFailures = budgetFailures;
        const actor = await observeMcpRemoteActor(
          bounded,
          attribution.href,
          attribution.href,
        );
        actorCache.set(attribution.href, actor);
        await checkMcpReadAccess(context);
        if (actor == null) {
          reasons.add(
            loader.signal.aborted || budgetFailures !== previousFailures
              ? "limit"
              : "remote_unavailable",
          );
        }
      }
      const author = actorCache.get(attribution.href);
      if (author == null) return null;
      const prepared = prepareMcpRemotePost(
        context.local,
        object,
        author.actor,
        author.handle,
      );
      if (
        prepared?.post.published == null ||
        +prepared.post.published > Date.now() + 5 * 60_000
      ) {
        reasons.add(loader.signal.aborted ? "limit" : "remote_unavailable");
        return null;
      }
      const current = await eligibility(prepared);
      if (current === false) return null;
      return {
        iri: id.href,
        prepared,
        saved: current != null,
        repairLink: current?.repairLink ?? false,
      };
    }

    const preparedNodes = new Map<string, RemoteNode>();
    async function save(node: RemoteNode) {
      if (node.saved && !node.repairLink) return true;
      await checkMcpReadAccess(context);
      const parent =
        node.prepared.parentIri == null
          ? undefined
          : preparedNodes.get(node.prepared.parentIri);
      if (parent != null && !parent.saved) {
        // A verified parent from this backfill was not acknowledged. Do not
        // make the dependent write permanent without that relationship.
        if (reasons.size === 0) reasons.add("storage_failed");
        return true;
      }
      if (loader.signal.aborted) {
        reasons.add("limit");
        return true;
      }
      try {
        await writePreparedMcpRemote(loader.signal, context.authorize, (tx) =>
          saveMcpRemotePost(tx, node.prepared),
        );
        node.saved = true;
        return true;
      } catch (error) {
        if (error instanceof McpRemoteWriteUnauthorized) throw error;
        context.signal.throwIfAborted();
        reasons.add(loader.signal.aborted ? "limit" : "storage_failed");
        return !(error instanceof McpRemoteStoreConflict);
      }
    }

    const rootNode = await prepare(root);
    if (rootNode == null) {
      if (baseline == null) return null;
      if (reasons.size === 0) reasons.add("remote_unavailable");
      const current = await latest();
      return current == null
        ? null
        : storedThread(current, "partial", [...reasons]);
    }
    preparedNodes.set(rootIri, rootNode);

    let remainingPosts = limitPosts;
    let remainingPages = limitPages;
    const seen = new Set([rootIri]);
    const attempted = new Map<string, Awaited<ReturnType<typeof readPost>>>();
    async function candidate(iri: string) {
      if (attempted.has(iri)) return attempted.get(iri) ?? null;
      if (remainingPosts <= 0 || loader.signal.aborted) {
        reasons.add("limit");
        return null;
      }
      remainingPosts--;
      const result = await readPost(iri);
      attempted.set(iri, result);
      return result;
    }
    const ancestors: RemoteNode[] = [];
    let nextParent = root.replyTargetId;
    for (
      let depth = 0;
      nextParent != null && !seen.has(nextParent.href);
      depth++
    ) {
      if (depth >= limitDepth || remainingPosts <= 0) {
        reasons.add("limit");
        break;
      }
      const parent = await candidate(nextParent.href);
      if (parent == null) break;
      const node = await prepare(parent);
      if (node == null) break;
      ancestors.push(node);
      preparedNodes.set(node.iri, node);
      seen.add(node.iri);
      nextParent = parent.replyTargetId;
    }
    if (nextParent != null && seen.has(nextParent.href)) {
      // Invalid remote relationships are not failed database writes.
      reasons.add("remote_unavailable");
    } else {
      for (const ancestor of ancestors.toReversed()) await save(ancestor);
      if (!(await save(rootNode))) return null;
    }

    const replies: RemoteNode[] = [];
    const queue = [{ object: root, depth: 0 }];
    while (queue.length > 0) {
      const { object, depth } = queue.shift()!;
      let next = object.repliesId;
      const parent = object.id!;
      if (next != null && depth >= limitDepth) {
        reasons.add("limit");
        continue;
      }
      const pages = new Set<string>();
      while (next != null) {
        if (
          pages.has(next.href) ||
          next.origin !== parent.origin ||
          mcpRemoteUrl(next.href, context.local) == null
        ) {
          reasons.add("remote_unavailable");
          break;
        }
        if (remainingPages <= 0 || loader.signal.aborted) {
          reasons.add("limit");
          break;
        }
        remainingPages--;
        pages.add(next.href);
        await checkMcpReadAccess(context);
        let collection: vocab.Collection;
        const previousFailures = budgetFailures;
        try {
          const document = await bounded.documentLoader(next.href);
          const parsed = await vocab.Object.fromJsonLd(
            document.document,
            bounded,
          );
          if (
            !(parsed instanceof vocab.Collection) ||
            new URL(document.documentUrl).origin !== next.origin ||
            (parsed.id != null && parsed.id.href !== next.href)
          ) {
            reasons.add("remote_unavailable");
            break;
          }
          collection = parsed;
        } catch (error) {
          if (previousFailures === budgetFailures) capture(error);
          break;
        }
        for (const entry of collection.itemIds) {
          if (seen.has(entry.href)) continue;
          if (
            !attempted.has(entry.href) &&
            (remainingPosts <= 0 || loader.signal.aborted)
          ) {
            reasons.add("limit");
            break;
          }
          const child = await candidate(entry.href);
          if (child?.replyTargetId?.href !== parent.href) continue;
          const node = await prepare(child);
          if (node == null) continue;
          preparedNodes.set(node.iri, node);
          if (!(await save(node))) continue;
          seen.add(node.iri);
          replies.push(node);
          queue.push({ object: child, depth: depth + 1 });
        }
        next =
          collection instanceof vocab.CollectionPage ||
          collection instanceof vocab.OrderedCollectionPage
            ? collection.nextId
            : collection.firstId;
      }
    }

    const current = await latest();
    if (current == null && (baseline != null || rootNode.saved)) return null;
    type ResultItem = Omit<
      NonNullable<typeof current>["post"],
      "id" | "reply_to" | "author"
    > & {
      id: string;
      reply_to: string | null;
      author: { id: string; handle: string };
      stored: boolean;
    };
    async function itemFor(node: RemoteNode): Promise<ResultItem | null> {
      if (excluded.has(node.iri)) return null;
      const current = await eligibility(node.prepared);
      if (current === false || (current == null && node.saved)) return null;
      if (current != null)
        return { ...current.post, reply_to: null, stored: true };
      const { post, account } = node.prepared;
      return {
        id: `iri:${post.iri}`,
        iri: post.iri,
        url: post.url ?? post.iri,
        author: { id: `iri:${account.iri}`, handle: account.handle },
        title: post.name ?? null,
        summary: post.summary ?? null,
        published: post.published ?? null,
        visibility: post.visibility,
        text: await extractText(post.contentHtml ?? null),
        stored: false,
        reply_to: null,
      };
    }
    const observedRoot = await itemFor(rootNode);
    if (
      observedRoot == null ||
      (current != null && observedRoot.id !== current.post.id)
    )
      return null;
    const rootItem =
      current == null ? observedRoot : { ...current.post, stored: true };
    const localAncestors = current?.ancestors ?? [];
    const localReplies = current?.replies ?? [];
    const items = new Map<string, ResultItem>(
      [...localAncestors, ...localReplies].map((item) => [
        item.iri,
        { ...item, stored: true },
      ]),
    );
    items.set(rootIri, rootItem);
    const connected = new Set([rootIri]);
    const parents = new Map<string, string | null>([
      [rootIri, root.replyTargetId?.href ?? null],
    ]);
    const candidates = new Set(localAncestors.map(({ iri }) => iri));
    const addedReplies: ResultItem[] = [];
    for (const node of ancestors) {
      const verified = await itemFor(node);
      const item = verified == null ? null : (items.get(node.iri) ?? verified);
      if (item == null) {
        candidates.delete(node.iri);
        break;
      }
      items.set(node.iri, item);
      connected.add(node.iri);
      candidates.add(node.iri);
      parents.set(node.iri, node.prepared.parentIri);
    }
    for (const node of replies) {
      const parent = node.prepared.parentIri;
      if (parent == null || !connected.has(parent)) continue;
      const verified = await itemFor(node);
      const item = verified == null ? null : (items.get(node.iri) ?? verified);
      if (item == null) {
        excluded.add(node.iri);
        continue;
      }
      if (!items.has(node.iri)) addedReplies.push(item);
      items.set(node.iri, item);
      connected.add(node.iri);
      parents.set(node.iri, parent);
    }
    const relations = (iri: string) => {
      const item = items.get(iri)!;
      const parent = parents.get(iri);
      return {
        ...item,
        reply_to:
          parent === undefined
            ? item.reply_to
            : parent == null
              ? null
              : (items.get(parent)?.id ?? null),
      };
    };
    const byId = new Map(
      [...items.values()].map((item) => [item.id, item.iri]),
    );
    const chain: ResultItem[] = [];
    const chainSeen = new Set([rootIri]);
    let nextId = relations(rootIri).reply_to;
    while (nextId != null) {
      const iri = byId.get(nextId);
      if (iri == null || !candidates.has(iri) || chainSeen.has(iri)) break;
      chainSeen.add(iri);
      const parent = relations(iri);
      chain.unshift(parent);
      nextId = parent.reply_to;
    }
    const children = new Map<string, ResultItem[]>();
    for (const { iri } of [...localReplies, ...addedReplies]) {
      if (chainSeen.has(iri) || excluded.has(iri)) continue;
      const item = relations(iri);
      if (item.reply_to == null) continue;
      const verified = attempted.get(iri);
      if (
        verified != null &&
        verified.replyTargetId?.href !== byId.get(item.reply_to)
      )
        continue;
      const siblings = children.get(item.reply_to) ?? [];
      siblings.push(item);
      children.set(item.reply_to, siblings);
    }
    const threadReplies: ResultItem[] = [];
    const replyParents = [rootItem.id];
    const emitted = new Set(replyParents);
    for (const parent of replyParents) {
      for (const reply of children.get(parent) ?? []) {
        if (emitted.has(reply.id)) continue;
        emitted.add(reply.id);
        threadReplies.push(reply);
        replyParents.push(reply.id);
      }
    }
    await checkMcpReadAccess(context);
    return {
      post: { ...relations(rootIri), reply_to: chain.at(-1)?.id ?? null },
      ancestors: chain.map((item, index) => ({
        ...item,
        reply_to: chain[index - 1]?.id ?? null,
      })),
      replies: threadReplies,
      truncated: current?.truncated ?? false,
      backfill: {
        status:
          reasons.size === 0 ? ("finished" as const) : ("partial" as const),
        reasons: [...reasons],
      },
    };
  };
}
