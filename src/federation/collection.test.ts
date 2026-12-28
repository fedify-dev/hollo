import { Collection, Note } from "@fedify/vocab";
import { expect, it, vi } from "vitest";

import { iterateCollection } from "./collection";

const first = "https://remote.test/page/1";
const second = "https://remote.test/page/2";
const canonical = first + "/canonical";

it.each([
  { name: "ends normally", next: undefined, cycle: false },
  { name: "links to the first page", next: first, cycle: true },
  {
    name: "links to the canonical ID of the first page",
    next: canonical,
    cycle: true,
  },
  {
    name: "resolves to the first page",
    next: undefined,
    cycle: true,
    duplicate: true,
  },
])(
  "visits each page once when the second page $name",
  async ({ next, cycle, duplicate = false }) => {
    const collection = new Collection({ first: new URL(first) });
    const onCycle = vi.fn();
    const loaded: string[] = [];
    const items = [];
    for await (const item of iterateCollection(collection, {
      onCycle,
      documentLoader: async (url) => {
        loaded.push(url);
        if (loaded.length > 2) throw new Error("Unexpected page");
        return {
          contextUrl: null,
          documentUrl: url,
          document: {
            "@context": "https://www.w3.org/ns/activitystreams",
            type: "CollectionPage",
            id: url === first || duplicate ? canonical : second,
            items: [{ type: "Note", id: url + "/note" }],
            next: url === first ? second : next,
          },
        };
      },
    })) {
      expect(item).toBeInstanceOf(Note);
      items.push(item.id?.href);
    }
    expect(items).toEqual(
      duplicate ? [first + "/note"] : [first + "/note", second + "/note"],
    );
    expect(loaded).toEqual([first, second]);
    expect(onCycle).toHaveBeenCalledTimes(cycle ? 1 : 0);
  },
);
