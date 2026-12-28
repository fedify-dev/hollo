// Run with node --expose-gc --import tsx scripts/measure-reply-pagination.ts.
// Add --baseline to use the original unguarded traversal in a fresh process.
import { Collection, traverseCollection } from "@fedify/vocab";

import { iterateCollection } from "../src/federation/collection";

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
function sample() {
  if (!global.gc) throw new Error("Run with --expose-gc");
  global.gc();
  const { rss, heapUsed } = process.memoryUsage();
  console.log({ lookups, rssMiB: rss / 2 ** 20, heapMiB: heapUsed / 2 ** 20 });
}

const traverse = process.argv.includes("--baseline")
  ? traverseCollection
  : iterateCollection;
const limit = new Error("Stopped at the synthetic page limit");
sample();
try {
  for await (const item of traverse(collection, {
    documentLoader(url) {
      if (url !== page) throw new Error("Unexpected URL");
      if (lookups === 20_000) throw limit;
      lookups++;
      if (lookups % 5000 === 0) sample();
      return cached;
    },
  })) {
    throw new Error(`Unexpected item ${item.id}`);
  }
  sample();
} catch (error) {
  if (error !== limit) throw error;
}
