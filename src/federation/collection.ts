import {
  type Object as APObject,
  type Collection,
  type DocumentLoader,
  Link,
} from "@fedify/vocab";

export interface IterateCollectionOptions {
  documentLoader?: DocumentLoader;
  contextLoader?: DocumentLoader;
  onCycle?: () => void;
  suppressError?: boolean;
  crossOrigin?: "ignore" | "throw" | "trust";
}

export async function* iterateCollection(
  collection: Collection,
  options?: IterateCollectionOptions,
): AsyncIterable<APObject> {
  // TODO: After upgrading to a Fedify release that resolves both
  // https://github.com/fedify-dev/fedify/issues/1502 and
  // https://github.com/fedify-dev/fedify/issues/1503, replace this loop
  // with traverseCollection() and use its cycle reporting to keep marking
  // incomplete reply scrapes as partial.

  // Empty pages can loop without yielding an item or spending another
  // request when the document loader caches responses. Track both the
  // link and the returned page ID, which can differ after a redirect.
  const visited = new Set<string>();
  let target = collection.firstId;
  let page = await collection.getFirst(options);
  while (true) {
    const id = page?.id;
    if (id != null && visited.has(id.href)) break;
    if (target != null) visited.add(target.href);
    if (id != null) visited.add(id.href);

    for await (const item of (page ?? collection).getItems(options)) {
      if (!(item instanceof Link)) yield item;
    }
    if (page == null) return;
    target = page.nextId;
    if (target != null && visited.has(target.href)) break;
    page = await page.getNext(options);
    if (page == null) return;
  }
  options?.onCycle?.();
}
