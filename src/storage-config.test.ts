import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

async function loadStorageConfig() {
  vi.resetModules();
  return import("./storage-config");
}

describe("emoji import storage configuration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("rejects using the public S3 bucket for emoji import archives", async () => {
    vi.stubEnv("S3_BUCKET", "public-media");
    vi.stubEnv("S3_EMOJI_IMPORT_BUCKET", "public-media");

    await expect(loadStorageConfig()).rejects.toThrow(
      "S3_EMOJI_IMPORT_BUCKET must differ from S3_BUCKET",
    );
  });

  it.each([
    ["/var/lib/hollo/media", "/var/lib/hollo/media"],
    ["/var/lib/hollo/media", "/var/lib/hollo/media/emoji-imports"],
    ["/var/lib/hollo/private/emoji-imports", "/var/lib/hollo/private"],
    ["media", "media/emoji-imports"],
  ])(
    "rejects an emoji import path inside public filesystem storage",
    async (publicPath, importPath) => {
      vi.stubEnv("FS_STORAGE_PATH", publicPath);
      vi.stubEnv("EMOJI_IMPORT_FS_PATH", importPath);

      await expect(loadStorageConfig()).rejects.toThrow(
        "EMOJI_IMPORT_FS_PATH must be outside FS_STORAGE_PATH",
      );
    },
  );

  it("permits an emoji import path outside public filesystem storage", async () => {
    vi.stubEnv("FS_STORAGE_PATH", "/var/lib/hollo/media");
    vi.stubEnv("EMOJI_IMPORT_FS_PATH", "/var/lib/hollo/emoji-imports");

    const config = await loadStorageConfig();
    expect(config.EMOJI_IMPORT_DISK).toBe("fs");
  });

  it("permits sibling paths with a shared prefix", async () => {
    vi.stubEnv("FS_STORAGE_PATH", "/var/lib/hollo/media");
    vi.stubEnv("EMOJI_IMPORT_FS_PATH", "/var/lib/hollo/media-private");

    await expect(loadStorageConfig()).resolves.toMatchObject({
      EMOJI_IMPORT_DISK: "fs",
    });
  });

  it("rejects an empty filesystem storage path", async () => {
    vi.stubEnv("DRIVE_DISK", "fs");
    vi.stubEnv("FS_STORAGE_PATH", "");

    await expect(loadStorageConfig()).rejects.toThrow(
      "FS_STORAGE_PATH must not be empty",
    );
  });

  it("preserves an absolute filesystem storage path", async () => {
    const storagePath = "/var/lib/hollo/media";
    vi.stubEnv("FS_STORAGE_PATH", storagePath);

    const config = await loadStorageConfig();
    expect(config.FS_STORAGE_PATH).toBe(storagePath);
  });

  it("resolves relative filesystem storage from the former driver base", async () => {
    vi.stubEnv("FS_STORAGE_PATH", "media");
    vi.stubEnv("EMOJI_IMPORT_FS_PATH", "private/imports");
    const config = await loadStorageConfig();
    expect(config.FS_STORAGE_PATH).toBe(
      resolve(dirname(import.meta.dirname), "media"),
    );
    expect(config.EMOJI_IMPORT_FS_PATH).toBe(resolve("private/imports"));
  });

  it("rejects a relative import path inside an absolute public path", async () => {
    vi.stubEnv("FS_STORAGE_PATH", resolve("media"));
    vi.stubEnv("EMOJI_IMPORT_FS_PATH", "media/imports");
    await expect(loadStorageConfig()).rejects.toThrow(
      "EMOJI_IMPORT_FS_PATH must be outside FS_STORAGE_PATH",
    );
  });

  it("resolves intermediate symlinks before checking public storage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hollo-storage-"));
    try {
      const publicPath = join(dir, "public");
      const privatePath = join(dir, "private");
      mkdirSync(publicPath);
      mkdirSync(privatePath);
      symlinkSync(publicPath, join(dir, "public-alias"));
      symlinkSync(privatePath, join(dir, "private-alias"));
      vi.stubEnv("FS_STORAGE_PATH", publicPath);
      vi.stubEnv("EMOJI_IMPORT_FS_PATH", join(dir, "public-alias", "imports"));
      await expect(loadStorageConfig()).rejects.toThrow(
        "EMOJI_IMPORT_FS_PATH must be outside FS_STORAGE_PATH",
      );
      vi.stubEnv("EMOJI_IMPORT_FS_PATH", join(dir, "private-alias", "imports"));
      await expect(loadStorageConfig()).resolves.toMatchObject({
        EMOJI_IMPORT_DISK: "fs",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses a private directory symlink and rejects a public directory symlink", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hollo-storage-"));
    try {
      const publicPath = join(dir, "public");
      const privatePath = join(dir, "private");
      const alias = join(dir, "alias");
      mkdirSync(publicPath);
      mkdirSync(privatePath);
      symlinkSync(privatePath, alias);
      const publicAlias = join(dir, "public-link");
      symlinkSync(publicPath, publicAlias);
      vi.stubEnv("FS_STORAGE_PATH", publicPath);
      vi.stubEnv("EMOJI_IMPORT_FS_PATH", alias);
      const config = await loadStorageConfig();
      expect(config.CANONICAL_EMOJI_IMPORT_FS_PATH).toBe(
        realpathSync(privatePath),
      );
      await expect(import("./storage")).resolves.toBeDefined();
      vi.stubEnv("EMOJI_IMPORT_FS_PATH", publicAlias);
      await expect(loadStorageConfig()).rejects.toThrow(
        "EMOJI_IMPORT_FS_PATH must be outside FS_STORAGE_PATH",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["", "emoji-imports"])(
    "rejects the public static root and its descendants without filesystem storage",
    async (suffix) => {
      vi.stubEnv("FS_STORAGE_PATH", undefined);
      vi.stubEnv(
        "EMOJI_IMPORT_FS_PATH",
        join(import.meta.dirname, "public", suffix),
      );

      await expect(loadStorageConfig()).rejects.toThrow(
        "EMOJI_IMPORT_FS_PATH must be outside the public static root",
      );
    },
  );
});
