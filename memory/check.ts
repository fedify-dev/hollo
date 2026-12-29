import { type Budget, checkBudget } from "./budget";
import { measure } from "./measure";
import { scenarios } from "./scenarios";

// Opt in by exact ID. The startup suite can consume real queue jobs.
const budgets: Budget[] = [
  {
    id: "reply-pagination-hollo",
    required: ["initialized", "finished-1"],
    // Node.js 24 measured <1 MiB with the fix and ~174 MiB at 20,000
    // lookups without it. Allow for differences in V8 and dependencies.
    maxGrowthMiB: 16,
  },
];

for (const budget of budgets) {
  const scenario = scenarios.find((s) => s.id === budget.id);
  if (scenario?.mode !== "workload") {
    throw new Error(`Expected a registered workload: ${budget.id}`);
  }
  const runs = [];
  for (let i = 0; i < 3; i++) runs.push(await measure(scenario, false));
  console.log(checkBudget(budget, runs));
}
