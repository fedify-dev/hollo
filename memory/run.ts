import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { delimiter, dirname } from "node:path";
import { parseArgs } from "node:util";

import metadata from "../package.json" with { type: "json" };
import { childPath, measure, nodeArgs } from "./measure";
import { delta, median, medianSample, type Sample } from "./metrics";
import { scenarios, type Scenario } from "./scenarios";

function measurePeak(selected: Scenario[], repeats: number, json: boolean) {
  // Only registered scenario IDs enter these commands, never the user's filter.
  const commands = selected.flatMap((s) => [
    "--command-name",
    s.id,
    ["node", ...nodeArgs(s), childPath, s.id, "--peak"].join(" "),
  ]);
  const result = spawnSync(
    "hyperfine",
    [
      "--shell=none",
      "--runs",
      String(repeats),
      "--metrics",
      "memory_peak_resident:MiB,time_wall_clock:ms",
      ...(json ? ["--style", "none", "--export-json", "-"] : []),
      ...commands,
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        PATH: dirname(process.execPath) + delimiter + process.env.PATH,
      },
    },
  );
  if (result.error)
    throw new Error("Cannot start Hyperfine. Run mise install.", {
      cause: result.error,
    });
  if (result.status !== 0)
    throw new Error(`Hyperfine failed (${result.signal ?? result.status})`);
}

async function summarize(
  scenario: Scenario,
  repeats: number,
  snapshot: boolean,
) {
  const runs: Sample[][] = [];
  for (let i = 0; i < repeats; i++) {
    runs.push(await measure(scenario, snapshot && i === 0));
  }
  const checkpoints = new Map<string, Sample["memory"][]>();
  for (const run of runs) {
    for (const { label, memory } of run.slice(1, -1)) {
      const group = checkpoints.get(label) ?? [];
      group.push(memory);
      checkpoints.set(label, group);
    }
  }
  return {
    id: scenario.id,
    mode: scenario.mode,
    target: scenario.target,
    runs: repeats,
    medianBefore: medianSample(runs.map((r) => r[0].memory)),
    medianAfter: medianSample(runs.map((r) => r.at(-1)!.memory)),
    medianDelta: median(runs.map((r) => delta(r[0].memory, r.at(-1)!.memory))),
    checkpoints: Array.from(checkpoints, ([label, values]) => ({
      label,
      runs: values.length,
      median: medianSample(values),
    })),
    heapSnapshotPath: snapshot ? `tmp/${scenario.id}.heapsnapshot` : null,
  };
}

function formatMiB(bytes: number): string {
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

const { values } = parseArgs({
  args: process.argv.slice(process.argv[2] === "--" ? 3 : 2),
  options: {
    repeats: { type: "string", default: "5" },
    filter: { type: "string" },
    snapshot: { type: "string" },
    list: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    peak: { type: "boolean" },
    json: { type: "boolean" },
  },
});
if (values.help) {
  console.log(`Usage: pnpm measure:memory [options]

  --list           List scenario IDs without starting any workloads
  --filter TEXT    Select IDs containing TEXT, including synthetic workloads
  --repeats N      Run each scenario in N fresh processes (default 5)
  --peak           Measure peak RSS and wall time with Hyperfine
  --json           Print only JSON (Hyperfine format with --peak)
  --snapshot ID    Save a heap snapshot after the first run of a selected ID

Without a filter the startup suite loads .env and can consume queue jobs.
Use an isolated local database. For an offline comparison, try:
  pnpm measure:memory --filter reply-pagination --repeats 3`);
  process.exit(0);
}
const repeats = Number(values.repeats);
if (!Number.isSafeInteger(repeats) || repeats < 1)
  throw new Error("Expected a positive repeat count");
if (values.filter === "")
  throw new Error("--filter requires a nonempty substring");
if (values.list) {
  for (const s of scenarios) console.log(`${s.id}\t${s.mode}\t${s.target}`);
  process.exit(0);
}
// Keep the default startup suite separate from opt-in synthetic workloads.
const selected = scenarios.filter((s) =>
  values.filter == null ? s.mode !== "workload" : s.id.includes(values.filter),
);
if (selected.length === 0)
  throw new Error(`No scenarios matched filter: ${values.filter}`);
if (values.peak) {
  if (values.snapshot != null)
    throw new Error("--peak cannot be combined with --snapshot");
  measurePeak(selected, repeats, values.json ?? false);
} else {
  if (values.snapshot != null) {
    if (!selected.some((s) => s.id === values.snapshot))
      throw new Error("--snapshot requires a selected scenario ID");
    await mkdir("tmp", { recursive: true });
  }
  const summaries = [];
  for (const scenario of selected) {
    summaries.push(
      await summarize(scenario, repeats, scenario.id === values.snapshot),
    );
  }
  console.log(
    JSON.stringify(
      {
        measuredAt: new Date().toISOString(),
        node: process.version,
        packageVersion: metadata.version,
        repeats,
        summaries,
      },
      null,
      2,
    ),
  );
  if (!values.json) {
    console.log("\nSummary:");
    for (const {
      id,
      mode,
      medianAfter: after,
      medianDelta: diff,
      checkpoints,
    } of summaries) {
      console.log(
        [
          `${id} (${mode})`,
          `after rss=${formatMiB(after.rss)}`,
          `after heapUsed=${formatMiB(after.heapUsed)}`,
          `delta rss=${formatMiB(diff.rss)}`,
          `delta heapUsed=${formatMiB(diff.heapUsed)}`,
          `delta external=${formatMiB(diff.external)}`,
        ].join(" | "),
      );
      for (const point of checkpoints) {
        console.log(
          `  ${point.label}: heapUsed=${formatMiB(point.median.heapUsed)} rss=${formatMiB(point.median.rss)}`,
        );
      }
    }
  }
}
