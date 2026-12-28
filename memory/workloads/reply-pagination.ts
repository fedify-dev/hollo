import { Collection, traverseCollection } from "@fedify/vocab";

import { iterateCollection } from "../../src/federation/collection";
import type { Checkpoint, Workload } from "../scenarios";

export const hollo: Workload = (checkpoint) =>
  run(iterateCollection, checkpoint);
export const fedify: Workload = (checkpoint) =>
  run(traverseCollection, checkpoint);

async function run(
  traverse: typeof iterateCollection | typeof traverseCollection,
  checkpoint: Checkpoint,
) {
  const id = "https://remote.test/users/example/statuses/1/replies";
  const page = id + "?page=true";
  const context = "https://www.w3.org/ns/activitystreams";
  const collection = await Collection.fromJsonLd({
    "@context": context,
    id,
    type: "Collection",
    first: { type: "CollectionPage", items: [], next: page },
  });
  const cached = Promise.resolve({
    contextUrl: null,
    documentUrl: page,
    document: {
      "@context": context,
      type: "CollectionPage",
      id: page,
      items: [],
      next: page,
    },
  });

  let lookups = 0;
  await checkpoint("initialized");
  // A cached empty page never yields an item. Bound the reproduction
  // inside the loader so it also terminates with older Fedify releases.
  const limit = new Error("Stopped at the synthetic page limit");
  try {
    for await (const item of traverse(collection, {
      async documentLoader(url) {
        if (url !== page) throw new Error("Unexpected URL");
        if (lookups === 20_000) throw limit;
        lookups++;
        if (lookups % 5000 === 0) await checkpoint(`lookup-${lookups}`);
        return cached;
      },
    })) {
      throw new Error(`Unexpected item ${item.id}`);
    }
  } catch (error) {
    if (error !== limit || traverse === iterateCollection) throw error;
  }
  await checkpoint(`finished-${lookups}`);
}
