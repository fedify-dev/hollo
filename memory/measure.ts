import { fork } from "node:child_process";

import type { Sample } from "./metrics";
import type { Scenario } from "./scenarios";

export const childPath = "memory/child.ts";

export function nodeArgs(scenario: Scenario) {
  return scenario.mode === "workload"
    ? ["--import", "tsx"]
    : ["--import", "tsx", "--env-file-if-exists=.env"];
}

export function measure(
  scenario: Scenario,
  snapshot: boolean,
): Promise<Sample[]> {
  return new Promise((resolve, reject) => {
    const child = fork(
      childPath,
      [scenario.id, ...(snapshot ? ["--snapshot"] : [])],
      {
        execArgv: ["--expose-gc", ...nodeArgs(scenario)],
        stdio: ["ignore", "ignore", "inherit", "ipc"],
        timeout: 60_000,
        killSignal: "SIGKILL",
      },
    );
    const samples: Sample[] = [];
    child.on("message", (sample: Sample) => samples.push(sample));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const last = samples.at(-1);
      if (
        code !== 0 ||
        samples[0]?.label !== "before" ||
        last?.label !== "after"
      ) {
        reject(
          new Error(
            `${scenario.id} failed (${signal ?? code}). Last sample: ${JSON.stringify(last ?? null)}`,
          ),
        );
      } else resolve(samples);
    });
  });
}
