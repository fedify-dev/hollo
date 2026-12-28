import { setTimeout as delay } from "node:timers/promises";
import { writeHeapSnapshot } from "node:v8";

import { sampleMemory, type Sample } from "./metrics";
import { scenarios } from "./scenarios";

const [id, mode] = process.argv.slice(2);
const scenario = scenarios.find((s) => s.id === id);
if (!scenario) throw new Error(`Unknown scenario: ${id}`);

const labels = new Set<string>();
async function checkpoint(label: string) {
  // Hyperfine measures the uninstrumented process, including startup.
  if (mode === "--peak") return;
  if (labels.has(label)) throw new Error(`Duplicate checkpoint: ${label}`);
  labels.add(label);
  const sample: Sample = { label, memory: await sampleMemory() };
  // Flush each checkpoint before continuing. A worker may run out of
  // memory or stop yielding to the event loop before the next sample.
  await new Promise<void>((resolve, reject) => {
    process.send!(sample, (error: Error | null) =>
      error ? reject(error) : resolve(),
    );
  });
}

if (scenario.mode === "workload") {
  const run = await scenario.load();
  await checkpoint("before");
  await run(checkpoint);
} else {
  Object.assign(process.env, scenario.env);
  await checkpoint("before");
  await import(scenario.target);
  await delay(scenario.stabilizeMs ?? 1000);
}
await checkpoint("after");
if (mode === "--snapshot") writeHeapSnapshot(`tmp/${scenario.id}.heapsnapshot`);
// Server scenarios intentionally leave listeners open.
process.exit(0);
