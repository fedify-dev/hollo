import {
  createFederation,
  MemoryKvStore,
  type Message,
  type MessageQueue,
  type MessageQueueEnqueueOptions,
} from "@fedify/fedify";
import { asc, eq } from "drizzle-orm";
import { strToU8, Zip, ZipPassThrough, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase, getFixtureFile } from "../tests/helpers";
import { EMOJI_IMPORT_MAX_ENTRY_COUNT } from "./custom-emoji-import-config";
import { registerCustomEmojiImports } from "./custom-emoji-import-tasks";
import db from "./db";
import {
  customEmojiImportJobs,
  customEmojiImportResults,
  customEmojis,
} from "./schema";
import { drive } from "./storage";
import { uuidv7 } from "./uuid";

vi.mock("./storage-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./storage-config")>()),
  EMOJI_IMPORT_DISK: "fs",
  EMOJI_IMPORT_FS_PATH: process.cwd(),
  CANONICAL_EMOJI_IMPORT_FS_PATH: process.cwd(),
}));

class TestQueue implements MessageQueue {
  messages: Message[] = [];

  async enqueue(
    message: Message,
    _options?: MessageQueueEnqueueOptions,
  ): Promise<void> {
    this.messages.push(message);
  }

  async listen(): Promise<void> {}
}

function fixture() {
  const queue = new TestQueue();

  const federation = createFederation<void>({
    kv: new MemoryKvStore(),
    queue: { task: queue },
    taskQueueResolution: "strict",
    manuallyStartQueue: true,
  });

  const tasks = registerCustomEmojiImports(federation);

  const ctx = federation.createContext(
    new URL("https://hollo.test"),
    undefined,
  );

  return {
    queue,
    tasks,
    ctx,
    run: () => federation.processQueuedTask(undefined, queue.messages.shift()!),
  };
}

async function emojiImage() {
  return new Uint8Array(
    await (await getFixtureFile("emoji.png", "image/png")).arrayBuffer(),
  );
}

function packedArchive(
  emojis: Array<{
    downloaded?: boolean;
    fileName: string;
    emoji: { name: string; category?: string | null };
  }>,
  files: Record<string, Uint8Array>,
) {
  return zipSync({
    "emoji-pack/meta.json": strToU8(
      JSON.stringify({
        metaVersion: 1,
        host: "",
        exportedAt: "2026-10-29T00:00:00.000Z",
        emojis,
      }),
    ),
    ...Object.fromEntries(
      Object.entries(files).map(([name, content]) => [
        `emoji-pack/${name}`,
        content,
      ]),
    ),
  });
}

describe("Custom emoji import tasks", () => {
  beforeEach(cleanDatabase);

  afterEach(() => {
    vi.restoreAllMocks();
    drive.restore();
    drive.restore("emojiImports");
  });

  it("rejects an oversized manifest before validating its entries", async () => {
    const archiveDisk = drive.fake("emojiImports");
    const jobId = uuidv7();
    const archiveKey = `emoji-imports/${jobId}/archive.zip`;
    await archiveDisk.put(
      archiveKey,
      zipSync({
        "meta.json": strToU8(
          JSON.stringify({
            emojis: Array(EMOJI_IMPORT_MAX_ENTRY_COUNT + 1).fill(null),
          }),
        ),
      }),
    );
    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey,
      status: "pending",
    });
    const f = fixture();
    await f.tasks.enqueue(f.ctx, jobId);
    await f.run();

    const job = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });
    expect(job).toMatchObject({
      status: "failed",
      error:
        "The custom emoji import failed. Check the server logs for details.",
    });
    expect(
      await db
        .select()
        .from(customEmojiImportResults)
        .where(eq(customEmojiImportResults.jobId, jobId)),
    ).toHaveLength(0);
  });

  it.each(["meta.json", "emoji-pack/meta.json", "emoji-pack/cat.png"])(
    "rejects duplicate ZIP entries for %s",
    async (path) => {
      const chunks: Uint8Array[] = [];
      const zip = new Zip((error, chunk) => {
        if (error != null) throw error;
        chunks.push(chunk);
      });
      const manifest = JSON.stringify({
        metaVersion: 1,
        host: "",
        exportedAt: "2026-10-29T00:00:00.000Z",
        emojis: [],
      });
      if (path.endsWith(".png")) {
        const entry = new ZipPassThrough("emoji-pack/meta.json");
        zip.add(entry);
        entry.push(strToU8(manifest), true);
      }
      for (let i = 0; i < 2; i++) {
        const entry = new ZipPassThrough(path);
        zip.add(entry);
        entry.push(strToU8(manifest), true);
      }
      zip.end();
      const archive = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        archive.set(chunk, offset);
        offset += chunk.length;
      }

      const archiveDisk = drive.fake("emojiImports");
      const jobId = uuidv7();
      const archiveKey = `emoji-imports/${jobId}/archive.zip`;
      await archiveDisk.put(archiveKey, archive);
      await db.insert(customEmojiImportJobs).values({
        id: jobId,
        archiveKey,
        status: "pending",
      });
      const f = fixture();
      await f.tasks.enqueue(f.ctx, jobId);
      await f.run();

      const job = await db.query.customEmojiImportJobs.findFirst({
        where: { id: { eq: jobId } },
      });
      expect(job).toMatchObject({ status: "failed" });
    },
  );

  it("imports an emoji from a Misskey packed emoji archive", async () => {
    expect.assertions(6);

    const imageDisk = drive.fake();
    const archiveDisk = drive.fake("emojiImports");

    const image = new Uint8Array(
      await (await getFixtureFile("emoji.png", "image/png")).arrayBuffer(),
    );

    const archive = zipSync({
      "emoji-pack/meta.json": strToU8(
        JSON.stringify({
          metaVersion: 1,
          host: "",
          exportedAt: "2026-10-29T00:00:00.000Z",
          emojis: [
            {
              downloaded: true,
              fileName: "cat.png",
              emoji: {
                name: "cat",
                category: "animals",
              },
            },
          ],
        }),
      ),
      "emoji-pack/cat.png": image,
    });

    const jobId = uuidv7();
    const archiveKey = `emoji-imports/${jobId}/archive.zip`;

    await archiveDisk.put(archiveKey, archive);

    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey,
      status: "pending",
    });

    const f = fixture();
    await f.tasks.enqueue(f.ctx, jobId);

    const reservedJob = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });
    expect(reservedJob?.attemptToken).not.toBeNull();

    await f.run();

    const job = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });

    expect(job).toMatchObject({
      status: "completed",
      importedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });

    const emoji = await db.query.customEmojis.findFirst({
      where: { shortcode: { eq: "cat" } },
    });

    expect(emoji).toMatchObject({
      shortcode: "cat",
      category: "animals",
      url:
        "http://hollo.test/assets/emojis/" +
        `${jobId}/${reservedJob!.attemptToken}/0.png`,
    });

    const results = await db
      .select({ reason: customEmojiImportResults.reason })
      .from(customEmojiImportResults)
      .where(eq(customEmojiImportResults.jobId, jobId));

    expect(results).toEqual([{ reason: "imported" }]);

    expect(() =>
      imageDisk.assertExists(
        `emojis/${jobId}/${reservedJob!.attemptToken}/0.png`,
      ),
    ).not.toThrow();

    expect(() => archiveDisk.assertMissing(archiveKey)).not.toThrow();
  });

  it("resumes an expired lease without repeating completed entries", async () => {
    expect.assertions(2);

    const archiveDisk = drive.fake("emojiImports");
    const image = new Uint8Array(
      await (await getFixtureFile("emoji.png", "image/png")).arrayBuffer(),
    );
    const archive = zipSync({
      "emoji-pack/meta.json": strToU8(
        JSON.stringify({
          metaVersion: 1,
          host: "",
          exportedAt: "2026-10-29T00:00:00.000Z",
          emojis: [
            {
              downloaded: true,
              fileName: "cat.png",
              emoji: { name: "cat" },
            },
          ],
        }),
      ),
      "emoji-pack/cat.png": image,
    });
    const jobId = uuidv7();
    const archiveKey = `emoji-imports/${jobId}/archive.zip`;
    await archiveDisk.put(archiveKey, archive);
    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey,
      status: "processing",
      processingStarted: new Date(Date.now() - 10 * 60_000),
      leaseExpiresAt: new Date(Date.now() - 60_000),
    });
    await db.insert(customEmojis).values({
      shortcode: "cat",
      url: "http://hollo.test/assets/emojis/cat.png",
      category: null,
    });
    await db.insert(customEmojiImportResults).values({
      id: uuidv7(),
      jobId,
      entryIndex: 0,
      originalShortcode: "cat",
      normalizedShortcode: "cat",
      reason: "imported",
      conflictingEntryIndex: null,
    });

    const f = fixture();
    await f.tasks.recover(f.ctx);
    await f.run();

    const job = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });
    const results = await db
      .select()
      .from(customEmojiImportResults)
      .where(eq(customEmojiImportResults.jobId, jobId));

    expect(job).toMatchObject({
      status: "completed",
      importedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });
    expect(results).toHaveLength(1);
  });

  it("fails the job when recording a duplicate emoji result fails", async () => {
    const archiveDisk = drive.fake("emojiImports");
    const image = new Uint8Array(
      await (await getFixtureFile("emoji.png", "image/png")).arrayBuffer(),
    );
    const archive = zipSync({
      "emoji-pack/meta.json": strToU8(
        JSON.stringify({
          metaVersion: 1,
          host: "",
          exportedAt: "2026-10-29T00:00:00.000Z",
          emojis: [
            {
              downloaded: true,
              fileName: "first.png",
              emoji: { name: "cat" },
            },
            {
              downloaded: true,
              fileName: "second.png",
              emoji: { name: "CAT" },
            },
          ],
        }),
      ),
      "emoji-pack/first.png": image,
      "emoji-pack/second.png": image,
    });
    const jobId = uuidv7();
    const archiveKey = `emoji-imports/${jobId}/archive.zip`;
    await archiveDisk.put(archiveKey, archive);
    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey,
      status: "pending",
    });

    const transaction = db.transaction.bind(db);
    let transactionCount = 0;
    vi.spyOn(db, "transaction").mockImplementation(async (callback) => {
      transactionCount += 1;
      if (transactionCount === 2) {
        throw new Error("database unavailable");
      }
      return transaction(callback);
    });

    const f = fixture();
    await f.tasks.enqueue(f.ctx, jobId);
    await f.run();

    const job = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });
    expect(job).toMatchObject({ status: "failed" });
  });

  it("records per-entry skipped and failed results while completing the job", async () => {
    const archiveDisk = drive.fake("emojiImports");
    const image = await emojiImage();
    const jobId = uuidv7();
    const archiveKey = `emoji-imports/${jobId}/archive.zip`;
    await archiveDisk.put(
      archiveKey,
      packedArchive(
        [
          {
            downloaded: false,
            fileName: "not-downloaded.png",
            emoji: { name: "skip" },
          },
          {
            downloaded: true,
            fileName: "../unsafe.png",
            emoji: { name: "unsafe" },
          },
          {
            downloaded: true,
            fileName: "missing.png",
            emoji: { name: "missing" },
          },
          {
            downloaded: true,
            fileName: "valid.png",
            emoji: { name: "invalid name" },
          },
          { downloaded: true, fileName: "text.txt", emoji: { name: "text" } },
        ],
        { "valid.png": image, "text.txt": strToU8("not an image") },
      ),
    );
    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey,
      status: "pending",
    });

    const f = fixture();
    await f.tasks.enqueue(f.ctx, jobId);
    await f.run();

    const job = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });
    const results = await db
      .select({ reason: customEmojiImportResults.reason })
      .from(customEmojiImportResults)
      .where(eq(customEmojiImportResults.jobId, jobId))
      .orderBy(asc(customEmojiImportResults.entryIndex));

    expect(job).toMatchObject({
      status: "completed",
      importedCount: 0,
      skippedCount: 1,
      failedCount: 4,
    });
    expect(results.map((result) => result.reason)).toEqual([
      "not_downloaded",
      "unsafe_file_path",
      "image_missing",
      "invalid_shortcode",
      "unsupported_image_type",
    ]);
  });

  it("preserves a committed emoji when saving progress fails", async () => {
    const imageDisk = drive.fake();
    const archiveDisk = drive.fake("emojiImports");
    const jobId = uuidv7();
    const archiveKey = `emoji-imports/${jobId}/archive.zip`;
    await archiveDisk.put(
      archiveKey,
      packedArchive(
        [{ downloaded: true, fileName: "cat.png", emoji: { name: "cat" } }],
        { "cat.png": await emojiImage() },
      ),
    );
    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey,
      status: "pending",
    });
    const f = fixture();
    await f.tasks.enqueue(f.ctx, jobId);
    const job = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });
    const getUrl = imageDisk.getUrl.bind(imageDisk);
    vi.spyOn(imageDisk, "getUrl").mockImplementationOnce(async (...args) => {
      const url = await getUrl(...args);
      vi.spyOn(db, "update").mockImplementationOnce(() => {
        throw new Error("progress update failed");
      });
      return url;
    });

    await f.run();

    expect(
      await db.query.customEmojis.findFirst({
        where: { shortcode: { eq: "cat" } },
      }),
    ).toMatchObject({ shortcode: "cat" });
    expect(
      await db
        .select({ reason: customEmojiImportResults.reason })
        .from(customEmojiImportResults)
        .where(eq(customEmojiImportResults.jobId, jobId)),
    ).toEqual([{ reason: "imported" }]);
    expect(() =>
      imageDisk.assertExists(`emojis/${jobId}/${job!.attemptToken}/0.png`),
    ).not.toThrow();
  });

  it("records NUL-containing shortcodes safely and imports later entries", async () => {
    const archiveDisk = drive.fake("emojiImports");
    const image = await emojiImage();
    const jobId = uuidv7();
    const archiveKey = `emoji-imports/${jobId}/archive.zip`;
    await archiveDisk.put(
      archiveKey,
      packedArchive(
        [
          {
            downloaded: true,
            fileName: "invalid.png",
            emoji: { name: "invalid\0shortcode" },
          },
          {
            downloaded: true,
            fileName: "valid.png",
            emoji: { name: "valid" },
          },
        ],
        { "invalid.png": image, "valid.png": image },
      ),
    );
    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey,
      status: "pending",
    });

    const f = fixture();
    await f.tasks.enqueue(f.ctx, jobId);
    await f.run();

    const job = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });
    const results = await db
      .select({
        originalShortcode: customEmojiImportResults.originalShortcode,
        normalizedShortcode: customEmojiImportResults.normalizedShortcode,
        reason: customEmojiImportResults.reason,
      })
      .from(customEmojiImportResults)
      .where(eq(customEmojiImportResults.jobId, jobId))
      .orderBy(asc(customEmojiImportResults.entryIndex));

    expect(job).toMatchObject({
      status: "completed",
      importedCount: 1,
      skippedCount: 0,
      failedCount: 1,
    });
    expect(results).toEqual([
      {
        originalShortcode: "invalid\\0shortcode",
        normalizedShortcode: "invalid\\0shortcode",
        reason: "invalid_shortcode",
      },
      {
        originalShortcode: "valid",
        normalizedShortcode: "valid",
        reason: "imported",
      },
    ]);
    expect(
      await db.query.customEmojis.findFirst({
        where: { shortcode: { eq: "valid" } },
      }),
    ).toMatchObject({ shortcode: "valid" });
  });

  it("records existing and in-pack duplicate shortcodes", async () => {
    const imageDisk = drive.fake();
    const archiveDisk = drive.fake("emojiImports");
    const image = await emojiImage();
    const jobId = uuidv7();
    const archiveKey = `emoji-imports/${jobId}/archive.zip`;
    await archiveDisk.put(
      archiveKey,
      packedArchive(
        [
          { downloaded: true, fileName: "cat.png", emoji: { name: "cat" } },
          {
            downloaded: true,
            fileName: "cat-upper.png",
            emoji: { name: "CAT" },
          },
          { downloaded: true, fileName: "dog.png", emoji: { name: "dog" } },
        ],
        { "cat.png": image, "cat-upper.png": image, "dog.png": image },
      ),
    );
    await db.insert(customEmojis).values({
      shortcode: "dog",
      url: "http://hollo.test/assets/emojis/dog.png",
      category: null,
    });
    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey,
      status: "pending",
    });

    const f = fixture();
    await f.tasks.enqueue(f.ctx, jobId);

    const reservedJob = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });
    expect(reservedJob?.attemptToken).not.toBeNull();

    await f.run();

    const job = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });
    const results = await db
      .select({
        reason: customEmojiImportResults.reason,
        conflictingEntryIndex: customEmojiImportResults.conflictingEntryIndex,
      })
      .from(customEmojiImportResults)
      .where(eq(customEmojiImportResults.jobId, jobId))
      .orderBy(customEmojiImportResults.entryIndex);

    expect(job).toMatchObject({
      status: "completed",
      importedCount: 1,
      skippedCount: 2,
      failedCount: 0,
    });
    expect(results).toEqual([
      { reason: "imported", conflictingEntryIndex: null },
      { reason: "duplicate_in_pack", conflictingEntryIndex: 0 },
      { reason: "duplicate_existing", conflictingEntryIndex: null },
    ]);
    expect(() =>
      imageDisk.assertMissing(
        `emojis/${jobId}/${reservedJob!.attemptToken}/2.png`,
      ),
    ).not.toThrow();
  });

  it("keeps a malformed archive for retry after marking its job failed", async () => {
    const archiveDisk = drive.fake("emojiImports");
    const jobId = uuidv7();
    const archiveKey = `emoji-imports/${jobId}/archive.zip`;
    await archiveDisk.put(archiveKey, strToU8("not a ZIP archive"));
    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey,
      status: "pending",
    });

    const f = fixture();
    await f.tasks.enqueue(f.ctx, jobId);
    await f.run();

    const job = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });
    expect(job).toMatchObject({ status: "failed" });
    expect(() => archiveDisk.assertExists(archiveKey)).not.toThrow();
  });

  it("retries cleanup of a completed import without changing its counts", async () => {
    const archiveDisk = drive.fake("emojiImports");
    const jobId = uuidv7();
    const archiveKey = `emoji-imports/${jobId}/archive.zip`;
    await archiveDisk.put(archiveKey, strToU8("archive"));
    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey,
      status: "completed",
      importedCount: 2,
      skippedCount: 1,
      failedCount: 3,
      completed: new Date(),
    });
    const f = fixture();
    const deleteSpy = vi
      .spyOn(archiveDisk, "delete")
      .mockRejectedValueOnce(new Error("unavailable"));
    await f.tasks.recover(f.ctx);
    expect(
      (
        await db.query.customEmojiImportJobs.findFirst({
          where: { id: { eq: jobId } },
        })
      )?.archiveCleanupPending,
    ).toBe(true);
    await f.tasks.recover(f.ctx);
    expect(deleteSpy).toHaveBeenCalledTimes(2);
    expect(() => archiveDisk.assertMissing(archiveKey)).not.toThrow();
    expect(
      await db.query.customEmojiImportJobs.findFirst({
        where: { id: { eq: jobId } },
      }),
    ).toMatchObject({
      status: "completed",
      importedCount: 2,
      skippedCount: 1,
      failedCount: 3,
      archiveCleanupPending: false,
    });
  });

  it("recovers expired leases even when archive deletion stalls", async () => {
    const archiveDisk = drive.fake("emojiImports");
    const expiredId = uuidv7();
    const completedId = uuidv7();
    await db.insert(customEmojiImportJobs).values([
      {
        id: expiredId,
        archiveKey: `emoji-imports/${expiredId}/archive.zip`,
        status: "processing",
        leaseExpiresAt: new Date(0),
      },
      {
        id: completedId,
        archiveKey: `emoji-imports/${completedId}/archive.zip`,
        status: "completed",
        completed: new Date(),
      },
    ]);
    vi.spyOn(archiveDisk, "delete").mockImplementation(
      () => new Promise<void>(() => {}),
    );
    const f = fixture();
    await f.tasks.recover(f.ctx);

    expect(f.queue.messages).toHaveLength(1);
    expect(
      await db.query.customEmojiImportJobs.findFirst({
        where: { id: { eq: expiredId } },
      }),
    ).toMatchObject({ status: "pending" });
    expect(
      await db.query.customEmojiImportJobs.findFirst({
        where: { id: { eq: completedId } },
      }),
    ).toMatchObject({ archiveCleanupPending: true });
  }, 15_000);

  it("does not recover a job with a live lease", async () => {
    const jobId = uuidv7();
    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey: `emoji-imports/${jobId}/archive.zip`,
      status: "processing",
      attemptToken: uuidv7(),
      processingStarted: new Date(),
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });

    const f = fixture();
    await f.tasks.recover(f.ctx);

    const job = await db.query.customEmojiImportJobs.findFirst({
      where: { id: { eq: jobId } },
    });
    expect(job).toMatchObject({ status: "processing" });
    expect(f.queue.messages).toHaveLength(0);
  });

  it("re-enqueues a pending job after its dispatch reservation expires", async () => {
    const jobId = uuidv7();
    await db.insert(customEmojiImportJobs).values({
      id: jobId,
      archiveKey: `emoji-imports/${jobId}/archive.zip`,
      status: "pending",
    });

    const f = fixture();
    await f.tasks.enqueue(f.ctx, jobId);
    const firstToken = (
      await db.query.customEmojiImportJobs.findFirst({
        where: { id: { eq: jobId } },
      })
    )?.attemptToken;
    await db
      .update(customEmojiImportJobs)
      .set({ nextDispatchAt: new Date(0) })
      .where(eq(customEmojiImportJobs.id, jobId));
    await f.tasks.recover(f.ctx);

    expect(f.queue.messages).toHaveLength(2);
    expect(
      (
        await db.query.customEmojiImportJobs.findFirst({
          where: { id: { eq: jobId } },
        })
      )?.attemptToken,
    ).toBe(firstToken);
    await f.run();
    expect(
      (
        await db.query.customEmojiImportJobs.findFirst({
          where: { id: { eq: jobId } },
        })
      )?.status,
    ).toBe("failed");
    await f.run();
    expect(
      (
        await db.query.customEmojiImportJobs.findFirst({
          where: { id: { eq: jobId } },
        })
      )?.status,
    ).toBe("failed");
  });
});
