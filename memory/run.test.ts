import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { expect, it } from "vitest";

import { scenarios } from "./scenarios";

const run = (...args: string[]) =>
  promisify(execFile)(process.execPath, [
    "--import",
    "tsx",
    "memory/run.ts",
    ...args,
  ]);

it("lists unique scenario IDs without starting the application", async () => {
  const ids = scenarios.map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
  const { stdout } = await run("--list");
  expect(
    stdout
      .trim()
      .split("\n")
      .map((line) => line.split("\t")[0]),
  ).toEqual(ids);
});

it("collects the same workload checkpoints across fresh processes", async () => {
  const { stdout } = await run(
    "--filter",
    "reply-pagination-hollo",
    "--repeats",
    "2",
    "--json",
  );
  const { summaries } = JSON.parse(stdout);
  expect(summaries).toMatchObject([
    {
      mode: "workload",
      id: "reply-pagination-hollo",
      runs: 2,
      medianBefore: { heapUsed: expect.any(Number) },
      medianAfter: {
        rss: expect.any(Number),
        heapSpaceUsed: expect.any(Object),
      },
      medianDelta: { heapUsed: expect.any(Number) },
      checkpoints: [
        { label: "initialized", runs: 2 },
        { label: "finished-1", runs: 2 },
      ],
    },
  ]);
}, 20_000);

it.each([
  [["--filter", "unknown-scenario"], "No scenarios matched"],
  [["--repeats", "1.5"], "positive repeat count"],
  [["--peak", "--snapshot", "server-web"], "--peak cannot be combined"],
  [
    ["--filter", "reply-pagination", "--snapshot", "server-web"],
    "selected scenario ID",
  ],
] as const)(
  "rejects invalid options %j before launch",
  async (args, message) => {
    await expect(run(...args)).rejects.toThrow(message);
  },
);
