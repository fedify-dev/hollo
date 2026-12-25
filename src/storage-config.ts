import { realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import { getLogger } from "@logtape/logtape";

const logger = getLogger(["hollo", "storage"]);

export type DriveDisk = "fs" | "s3";

if (
  // oxlint-disable-next-line typescript/dot-notation
  process.env["FS_ASSET_PATH"] !== undefined &&
  // oxlint-disable-next-line typescript/dot-notation
  process.env["FS_STORAGE_PATH"] === undefined
) {
  logger.warn("FS_ASSET_PATH is deprecated; use FS_STORAGE_PATH instead.");
  // oxlint-disable-next-line typescript/dot-notation
  process.env["FS_STORAGE_PATH"] = process.env["FS_ASSET_PATH"];
}

// oxlint-disable-next-line typescript/dot-notation
const fsStoragePath = process.env["FS_STORAGE_PATH"];

let driveDisk: DriveDisk;

// oxlint-disable-next-line typescript/dot-notation
const driveDiskEnv = process.env["DRIVE_DISK"];
if (driveDiskEnv === undefined) {
  logger.warn(
    "DRIVE_DISK is not configured; defaults to 's3'.  " +
      "The DRIVE_DISK environment variable will be mandatory in the future versions.",
  );
  driveDisk = "s3";
} else if (driveDiskEnv.toLowerCase() === "s3") {
  driveDisk = "s3";
} else if (driveDiskEnv.toLowerCase() === "fs") {
  driveDisk = "fs";
} else {
  throw new Error(`Unknown DRIVE_DISK value: '${driveDiskEnv}'`);
}

export const DRIVE_DISK: DriveDisk = driveDisk;

if (driveDisk === "fs" && fsStoragePath === "") {
  throw new Error("FS_STORAGE_PATH must not be empty");
}

// Keep relative paths compatible with the former filesystem driver.
export const FS_STORAGE_PATH =
  fsStoragePath == null
    ? undefined
    : isAbsolute(fsStoragePath)
      ? fsStoragePath
      : resolve(dirname(import.meta.dirname), fsStoragePath);

if (
  // oxlint-disable-next-line typescript/dot-notation
  process.env["ASSET_URL_BASE"] !== undefined &&
  // oxlint-disable-next-line typescript/dot-notation
  process.env["STORAGE_URL_BASE"] === undefined
) {
  logger.warn("ASSET_URL_BASE is deprecated; use STORAGE_URL_BASE instead.");
  // oxlint-disable-next-line typescript/dot-notation
  process.env["STORAGE_URL_BASE"] = process.env["ASSET_URL_BASE"];
}

if (
  driveDisk === "s3" &&
  // oxlint-disable-next-line typescript/dot-notation
  process.env["S3_URL_BASE"] !== undefined &&
  // oxlint-disable-next-line typescript/dot-notation
  process.env["STORAGE_URL_BASE"] === undefined
) {
  logger.warn("S3_URL_BASE is deprecated; use STORAGE_URL_BASE instead.");
  // oxlint-disable-next-line typescript/dot-notation
  process.env["STORAGE_URL_BASE"] = process.env["S3_URL_BASE"];
}

// oxlint-disable-next-line typescript/dot-notation
export const STORAGE_URL_BASE = process.env["STORAGE_URL_BASE"];

if (!STORAGE_URL_BASE) {
  throw new Error("STORAGE_URL_BASE is required");
}

export type EmojiImportDisk = "fs" | "s3";

export const S3_EMOJI_IMPORT_BUCKET =
  process.env["S3_EMOJI_IMPORT_BUCKET"] || undefined;
const emojiImportFsPath = process.env["EMOJI_IMPORT_FS_PATH"] || undefined;
export const EMOJI_IMPORT_FS_PATH =
  emojiImportFsPath == null ? undefined : resolve(emojiImportFsPath);

if (S3_EMOJI_IMPORT_BUCKET != null && EMOJI_IMPORT_FS_PATH != null) {
  throw new Error(
    "Set either S3_EMOJI_IMPORT_BUCKET or EMOJI_IMPORT_FS_PATH, not both.",
  );
}

if (
  S3_EMOJI_IMPORT_BUCKET != null &&
  S3_EMOJI_IMPORT_BUCKET === process.env["S3_BUCKET"]
) {
  throw new Error(
    "S3_EMOJI_IMPORT_BUCKET must differ from S3_BUCKET to keep emoji import archives private.",
  );
}

function canonicalPath(path: string): string {
  const absolutePath = resolve(path);
  try {
    return realpathSync(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(absolutePath);
    if (parent === absolutePath) throw error;
    return join(canonicalPath(parent), basename(absolutePath));
  }
}

function containsPath(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return (
    path === "" ||
    (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  );
}

export const CANONICAL_EMOJI_IMPORT_FS_PATH =
  EMOJI_IMPORT_FS_PATH == null
    ? undefined
    : canonicalPath(EMOJI_IMPORT_FS_PATH);

if (EMOJI_IMPORT_FS_PATH != null) {
  const emojiImportPath = CANONICAL_EMOJI_IMPORT_FS_PATH!;
  const publicRoots = [
    {
      path: resolve(import.meta.dirname, "public"),
      name: "the public static root",
    },
    ...(FS_STORAGE_PATH != null
      ? [{ path: FS_STORAGE_PATH, name: "FS_STORAGE_PATH" }]
      : []),
  ];
  for (const root of publicRoots) {
    const publicPath = canonicalPath(root.path);
    if (
      containsPath(publicPath, emojiImportPath) ||
      containsPath(emojiImportPath, publicPath)
    ) {
      throw new Error(
        `EMOJI_IMPORT_FS_PATH must be outside ${root.name} to keep emoji import archives private.`,
      );
    }
  }
}

export const EMOJI_IMPORT_DISK: EmojiImportDisk | undefined =
  S3_EMOJI_IMPORT_BUCKET != null
    ? "s3"
    : EMOJI_IMPORT_FS_PATH != null
      ? "fs"
      : undefined;
