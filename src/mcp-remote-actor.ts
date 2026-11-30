import * as vocab from "@fedify/vocab";
import { z } from "zod";

import type { createMcpRemoteLoader } from "./mcp-remote-loader";

type Loader = Pick<
  ReturnType<typeof createMcpRemoteLoader>,
  "signal" | "documentLoader" | "contextLoader" | "webFinger"
>;

const actorLinks = z.object({
  subject: z.string().max(325),
  links: z
    .array(
      z.object({
        rel: z.string(),
        type: z.string().optional(),
        href: z.string().max(2048).optional(),
      }),
    )
    .max(100),
});

function normalizeAcct(handle: string): string | null {
  const parts = /^([^@/\s]+)@([a-z0-9.-]+)$/i.exec(handle);
  return parts == null || handle.length > 320
    ? null
    : `${parts[1]}@${parts[2].toLowerCase()}`;
}

function httpsUrl(value: string): URL | null {
  if (value.length > 2048 || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    url.port === ""
    ? url
    : null;
}

async function actorUrlFromHandle(loader: Loader, handle: string) {
  const jrd = actorLinks.safeParse(await loader.webFinger(handle));
  if (
    !jrd.success ||
    !jrd.data.subject.startsWith("acct:") ||
    normalizeAcct(jrd.data.subject.slice(5)) !== handle
  )
    return null;
  const links = new Set<string>();
  for (const { rel, type, href } of jrd.data.links) {
    if (rel !== "self" || href == null || type == null) continue;
    const media = type.split(";")[0].trim().toLowerCase();
    if (
      media !== "application/activity+json" &&
      media !== "application/ld+json"
    )
      continue;
    const url = httpsUrl(href);
    if (url != null) links.add(url.href);
  }
  const [iri] = links;
  return links.size === 1 ? new URL(iri) : null;
}

export async function observeMcpRemoteActor(
  loader: Loader,
  identifier: string,
  canonicalIri?: string,
): Promise<{ actor: vocab.Actor; handle: string } | null> {
  if (loader.signal.aborted) return null;
  try {
    const handle = normalizeAcct(identifier.replace(/^@/, ""));
    const target =
      handle == null
        ? httpsUrl(identifier)
        : await actorUrlFromHandle(loader, handle);
    if (target == null || loader.signal.aborted) return null;
    const document = await loader.documentLoader(target.href);
    const actor = await vocab.Object.fromJsonLd(document.document, {
      documentLoader: loader.documentLoader,
      contextLoader: loader.contextLoader,
    });
    if (
      !vocab.isActor(actor) ||
      actor.id == null ||
      new URL(document.documentUrl).origin !== target.origin ||
      actor.id.origin !== target.origin ||
      httpsUrl(actor.id.href) == null ||
      (canonicalIri != null && actor.id.href !== canonicalIri)
    )
      return null;
    if (handle != null) {
      // WebFinger names an actor, not a display page claiming another actor.
      if (actor.id.href !== target.href) return null;
      return loader.signal.aborted ? null : { actor, handle: `@${handle}` };
    }
    const username = actor.preferredUsername?.toString();
    if (username == null) return null;
    const derived = normalizeAcct(`${username}@${actor.id.hostname}`);
    if (derived == null || loader.signal.aborted) return null;
    const confirmed = await actorUrlFromHandle(loader, derived);
    return !loader.signal.aborted && confirmed?.href === actor.id.href
      ? { actor, handle: `@${derived}` }
      : null;
  } catch {
    return null;
  }
}
