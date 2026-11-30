import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { cleanDatabase } from "../tests/helpers";
import { createAccount } from "../tests/helpers/oauth";
import { db } from "./db";
import {
  beginMcpPostObservation,
  isMcpPostVisible,
  recordMcpPostObservation,
} from "./mcp-post-observations";
import { createMcpLocalReads } from "./mcp-read";
import { mcpPostObservations, posts } from "./schema";
import { uuidv7 } from "./uuid";

const iri = "https://origin.example/posts/1";
const reads = createMcpLocalReads(isMcpPostVisible);
const earlier = "2020-01-01T00:00:00.000001Z";
const middle = "2020-01-01T00:00:00.000002Z";
const later = "2020-01-01T00:00:00.000003Z";

describe("MCP post observations", () => {
  beforeEach(cleanDatabase);

  it("hides an observed IRI only in the MCP read path, until newer confirmation", async () => {
    const owner = await createAccount();
    const id = uuidv7();
    await db.insert(posts).values({
      id,
      iri,
      accountId: owner.id,
      type: "Note",
      visibility: "public",
      published: new Date(),
    });
    expect(await reads.getPost(owner.id, iri)).toMatchObject({ id });
    await recordMcpPostObservation(iri, middle, true);
    expect(await reads.getPost(owner.id, iri)).toBeNull();
    expect(await reads.getThread(owner.id, iri)).toBeNull();
    expect(
      await db.select({ id: posts.id }).from(posts).where(eq(posts.iri, iri)),
    ).toEqual([{ id }]);

    await recordMcpPostObservation(iri, earlier, false);
    await recordMcpPostObservation(iri, middle, false);
    expect(await reads.getPost(owner.id, iri)).toBeNull();
    await recordMcpPostObservation(iri, later, false);
    expect(await reads.getPost(owner.id, iri)).toMatchObject({ id });

    await recordMcpPostObservation(iri, earlier, true);
    await recordMcpPostObservation(iri, middle, false);
    expect(await reads.getPost(owner.id, iri)).toBeNull();
    expect(await beginMcpPostObservation()).toMatch(/^\d{4}-\d{2}-\d{2} /);
  });

  it("does not create rows for already public posts", async () => {
    await recordMcpPostObservation(iri, earlier, false);
    expect(await db.select().from(mcpPostObservations)).toEqual([]);
  });
});
