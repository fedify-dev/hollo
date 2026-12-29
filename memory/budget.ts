import { metricMedian, type Sample } from "./metrics";

export interface Budget {
  id: string;
  required: string[];
  maxGrowthMiB: number;
}

type Reading = { label: string; memory: Pick<Sample["memory"], "heapUsed"> };

export function checkBudget(budget: Budget, runs: Reading[][]) {
  const increases = runs.map((run, index) => {
    for (const label of ["before", ...budget.required, "after"]) {
      if (!run.some((s) => s.label === label)) {
        throw new Error(
          `${budget.id} run ${index + 1} missed checkpoint ${label}`,
        );
      }
    }
    const largest = Math.max(...run.map((s) => s.memory.heapUsed));
    return largest - run[0].memory.heapUsed;
  });
  const growth = metricMedian(increases) / 1024 ** 2;
  const report = `${budget.id}: median sampled heap growth ${growth.toFixed(2)} MiB (budget ${budget.maxGrowthMiB} MiB)`;
  if (!Number.isFinite(growth) || growth > budget.maxGrowthMiB) {
    throw new Error(report);
  }
  return report;
}
