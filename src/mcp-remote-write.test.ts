import { beforeEach, describe, expect, it, vi } from "vitest";

import { cleanDatabase } from "../tests/helpers";
import { db, type Transaction } from "./db";
import {
  McpRemoteWriteUnauthorized,
  writePreparedMcpRemote,
} from "./mcp-remote-write";
import { mcpPostObservations } from "./schema";

const iri = "https://origin.example/posts/1";
const startedAt = "2026-01-01T00:00:00Z";

async function write(tx: Transaction) {
  await tx
    .insert(mcpPostObservations)
    .values({ iri, startedAt, suppressed: true });
  return iri;
}

describe("MCP prepared remote writes", () => {
  beforeEach(cleanDatabase);

  it("reports a committed write only after rechecking permission", async () => {
    const authorize = vi.fn(async () => true);
    expect(
      await writePreparedMcpRemote(
        new AbortController().signal,
        authorize,
        write,
      ),
    ).toBe(iri);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(await db.select().from(mcpPostObservations)).toMatchObject([
      { iri },
    ]);
  });

  it("does not start a write when permission is lost before the transaction", async () => {
    const prepared = vi.fn(write);
    await expect(
      writePreparedMcpRemote(
        new AbortController().signal,
        async () => false,
        prepared,
      ),
    ).rejects.toBeInstanceOf(McpRemoteWriteUnauthorized);
    expect(prepared).not.toHaveBeenCalled();
    expect(await db.select().from(mcpPostObservations)).toEqual([]);
  });

  it("rolls back if permission is lost before commit", async () => {
    const authorize = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    await expect(
      writePreparedMcpRemote(new AbortController().signal, authorize, write),
    ).rejects.toBeInstanceOf(McpRemoteWriteUnauthorized);
    expect(await db.select().from(mcpPostObservations)).toEqual([]);
  });

  it("rolls back when cancellation arrives as the final permission check settles", async () => {
    const controller = new AbortController();
    const authorize = vi
      .fn(async () => true)
      .mockImplementationOnce(async () => true);
    authorize.mockImplementationOnce(async () => {
      queueMicrotask(() => queueMicrotask(() => controller.abort()));
      return true;
    });
    await expect(
      writePreparedMcpRemote(controller.signal, authorize, write),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(await db.select().from(mcpPostObservations)).toEqual([]);
  });

  it("awaits rollback after cancellation and does not start with an aborted signal", async () => {
    const controller = new AbortController();
    const authorize = vi.fn(async () => true);
    await expect(
      writePreparedMcpRemote(controller.signal, authorize, async (tx) => {
        await write(tx);
        controller.abort();
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(await db.select().from(mcpPostObservations)).toEqual([]);

    const prepared = vi.fn(write);
    await expect(
      writePreparedMcpRemote(controller.signal, authorize, prepared),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(prepared).not.toHaveBeenCalled();
    expect(authorize).toHaveBeenCalledTimes(1);
  });
});
