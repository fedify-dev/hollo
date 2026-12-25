import {
  hashtag,
  type PluginOptions as HashtagPluginOptions,
} from "@fedify/markdown-it-hashtag";
import {
  mention,
  type PluginOptions as MentionPluginOptions,
} from "@fedify/markdown-it-mention";
import { type DocumentLoader, isActor, lookupObject } from "@fedify/vocab";
import { getLogger } from "@logtape/logtape";
import { inArray } from "drizzle-orm";
import { escape } from "es-toolkit";
import {
  type Env as MarkdownItEnv,
  type MarkdownIt as MarkdownItInstance,
} from "markdown-it";
import {
  getReadingDefinitions,
  type ReadingDefinition,
} from "markdown-it-reading-definitions";
import replaceLink, { type ReplaceLinkOptions } from "markdown-it-replace-link";

import { CUSTOM_EMOJI_REGEXP } from "./custom-emoji";
import type { DatabaseLike } from "./db";
import { persistAccount } from "./federation/account";
import { type ASPost, isPost } from "./federation/post";
import {
  isGukhanmunEnabled,
  transformPostHtmlWithGukhanmun,
} from "./gukhanmun";
import {
  createMarkdownIt as createBaseMarkdownIt,
  createPostMarkdownIt,
  type PostMarkdownOptions,
} from "./markdown";
import { getMarkdownExtensions } from "./markdown-settings";
import * as schema from "./schema";
import type { Uuid } from "./uuid";

const logger = getLogger(["hollo", "text"]);

// oxlint-disable-next-line typescript/dot-notation
const ALLOW_HTML = process.env["ALLOW_HTML"]?.trim()?.toLowerCase() === "true";

export interface FormatResult {
  html: string;
  mentions: Uuid[];
  hashtags: string[];
  emojis: Record<string, string>;
  previewLink: string | null;
  quoteTarget: ASPost | null;
  readingDefinitions: readonly ReadingDefinition[];
}

interface Env extends MarkdownItEnv {
  hashtags: string[];
  previewLink: string | null;
  links: string[];
}

type MarkdownItPlugin<Params extends unknown[] = []> = (
  md: MarkdownItInstance,
  ...params: Params
) => void;

function asMarkdownItPlugin<Params extends unknown[]>(
  plugin: unknown,
): MarkdownItPlugin<Params> {
  return plugin as MarkdownItPlugin<Params>;
}

// These plugins still publish markdown-it 14 types, but their runtime plugin
// API remains compatible with markdown-it 15.
const hashtagPlugin = asMarkdownItPlugin<[HashtagPluginOptions]>(hashtag);
const mentionPlugin = asMarkdownItPlugin<[MentionPluginOptions]>(mention);
const replaceLinkPlugin = asMarkdownItPlugin<[ReplaceLinkOptions]>(replaceLink);

const FENCED_CODE_BLOCK_REGEXP = /(^|\n) {0,3}(?:`{3,}|~{3,})/;
const INDENTED_CODE_BLOCK_REGEXP = /(^|\n)(?: {4}|\t)\S/;

let shikiPluginPromise: Promise<MarkdownItPlugin> | undefined;

async function getShikiPlugin(): Promise<MarkdownItPlugin> {
  if (shikiPluginPromise == null) {
    shikiPluginPromise = (async () => {
      const { default: Shiki } = await import("@shikijs/markdown-it");
      return asMarkdownItPlugin(
        await Shiki({
          themes: {
            light: "one-light",
            dark: "one-dark-pro",
          },
          defaultColor: "light-dark()",
        }),
      );
    })();
  }

  return await shikiPluginPromise;
}

export function createMarkdownIt(): MarkdownItInstance {
  return createBaseMarkdownIt(ALLOW_HTML);
}

function containsCodeBlock(text: string): boolean {
  return (
    FENCED_CODE_BLOCK_REGEXP.test(text) || INDENTED_CODE_BLOCK_REGEXP.test(text)
  );
}

export async function formatText(
  db: DatabaseLike,
  text: string,
  options: {
    url: URL | string;
    contextLoader?: DocumentLoader;
    documentLoader?: DocumentLoader;
    markdown?: Pick<
      PostMarkdownOptions,
      "extensions" | "documentId" | "permalink" | "customReadings"
    >;
  },
): Promise<FormatResult> {
  // List all mentions:
  const draft =
    options.markdown == null
      ? createMarkdownIt().use(mentionPlugin, {}).use(hashtagPlugin, {})
      : await createPostMarkdownIt({
          ...options.markdown,
          allowHtml: ALLOW_HTML,
          draft: true,
        });
  const draftEnv: { mentions: string[]; visibleText?: string[] } = {
    mentions: [],
  };
  draft.render(text, draftEnv);

  // Collect already persisted accounts:
  const handles: Record<string, { id: Uuid; href: string }> = {};
  const handleList =
    draftEnv.mentions.length > 0
      ? await db
          .select({
            handle: schema.accounts.handle,
            id: schema.accounts.id,
            url: schema.accounts.url,
            iri: schema.accounts.iri,
          })
          .from(schema.accounts)
          .where(inArray(schema.accounts.handle, draftEnv.mentions))
      : [];
  for (const { handle, id, url, iri } of handleList) {
    handles[handle] = { href: url ?? iri, id };
  }

  // Persist new accounts:
  for (const mention of draftEnv.mentions) {
    if (mention in handles) continue;
    const actor = await lookupObject(mention, options);
    if (!isActor(actor) || actor.id == null) continue;
    const account = await persistAccount(db, actor, options.url, options);
    if (account == null) continue;
    handles[account.handle] = {
      href: account.url ?? account.iri,
      id: account.id,
    };
  }

  // Collect custom emojis:
  const emojis: string[] = [];
  for (const m of (draftEnv.visibleText?.join("\n") ?? text).matchAll(
    CUSTOM_EMOJI_REGEXP,
  ))
    emojis.push(m[1]);
  const customEmojis =
    emojis.length > 0
      ? await db.query.customEmojis.findMany({
          where: { shortcode: { in: emojis } },
        })
      : [];

  // Render the final HTML:
  const mentionOptions: MentionPluginOptions = {
    link(handle) {
      if (handle in handles) return handles[handle].href;
      return null;
    },
    linkAttributes(handle: string) {
      return {
        "data-account-id": handles[handle].id,
        "data-account-handle": handle,
        translate: "no",
        class: "h-card u-url mention",
      };
    },
    label(handle: string) {
      const bareHandle = handle.replaceAll(/(?:^@)|(?:@[^@]+$)/g, "");
      return `@<span>${escape(bareHandle)}</span>`;
    },
  };
  const hashtagOptions: HashtagPluginOptions = {
    link(tag) {
      return new URL(
        `/tags/${encodeURIComponent(tag.substring(1))}`,
        options.url,
      ).href;
    },
    linkAttributes(tag: string) {
      return {
        "data-tag": tag.substring(1),
        class: "mention hashtag",
        rel: "tag",
      };
    },
    label(tag: string) {
      return `#<span>${escape(tag.substring(1))}</span>`;
    },
  };
  const md =
    options.markdown == null
      ? createMarkdownIt()
          .use(mentionPlugin, mentionOptions)
          .use(hashtagPlugin, hashtagOptions)
      : await createPostMarkdownIt({
          ...options.markdown,
          allowHtml: ALLOW_HTML,
          mention: mentionOptions,
          hashtag: hashtagOptions,
        });
  if (options.markdown == null)
    md.use(replaceLinkPlugin, {
      processHTML: false,
      replaceLink(link: string, env: Env) {
        if (link.startsWith("http://") || link.startsWith("https://")) {
          env.links.push(link);
          env.previewLink = link;
          return link;
        }
        return new URL(link, new URL("/", options.url)).href;
      },
    });
  if (containsCodeBlock(text)) {
    md.use(await getShikiPlugin());
  }
  const env: Env = {
    hashtags: [],
    previewLink: null,
    links: [],
  };
  const html = md.render(text, env);
  // Parser internals can include the full body and footnote definitions.
  // Keep diagnostics limited to the metadata logged before extensions.
  logger.debug("Markdown-It environment: {env}", {
    env: {
      mentions: env.mentions,
      hashtags: env.hashtags,
      previewLink: env.previewLink,
      links: env.links,
    },
  });
  let quoteTarget: ASPost | null = null;
  for (const link of env.links) {
    const object = await lookupObject(link, options);
    if (isPost(object)) {
      quoteTarget = object;
      break;
    }
  }
  return {
    html: cleanupRedundantWhitespacesInHtml(html),
    mentions: Object.values(handles).map((v) => v.id),
    hashtags: env.hashtags,
    previewLink: env.previewLink,
    quoteTarget,
    readingDefinitions: getReadingDefinitions(env),
    emojis: Object.fromEntries(
      customEmojis.map((emoji) => [`:${emoji.shortcode}:`, emoji.url]),
    ),
  };
}

export function cleanupRedundantWhitespacesInHtml(html: string): string {
  return html.replaceAll(
    /(<\/(?:h[123456r]|li|ol|p|pre|ul)?>)\s+(<(?:h[123456r]|li|ol|p|pre|ul)>)/g,
    (_, a, b) => a + b,
  );
}

export async function extractCustomEmojis(
  db: DatabaseLike,
  text: string,
): Promise<Record<string, string>> {
  const emojis = new Set<string>();
  for (const m of text.matchAll(CUSTOM_EMOJI_REGEXP)) emojis.add(m[1]);
  const customEmojis =
    emojis.size > 0
      ? await db.query.customEmojis.findMany({
          where: { shortcode: { in: [...emojis] } },
        })
      : [];
  return Object.fromEntries(
    customEmojis.map((emoji) => [`:${emoji.shortcode}:`, emoji.url]),
  );
}

export async function formatPostContent(
  db: DatabaseLike,
  text: string,
  language: string | null | undefined,
  options: {
    url: URL | string;
    documentId: string;
    permalink: string;
    contextLoader?: DocumentLoader;
    documentLoader?: DocumentLoader;
  },
): Promise<FormatResult> {
  const result = await formatText(db, text, {
    ...options,
    markdown: {
      extensions: getMarkdownExtensions(),
      documentId: options.documentId,
      permalink: options.permalink,
      customReadings: isGukhanmunEnabled(language),
    },
  });
  result.html = await transformPostHtmlWithGukhanmun(
    result.html,
    language,
    result.readingDefinitions.map(({ term, reading }) => ({
      hanja: term,
      reading,
    })),
  );
  return result;
}

// cSpell: ignore linkify shiki shikijs
