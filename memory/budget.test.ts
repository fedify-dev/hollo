import { expect, it } from "vitest";

import { checkBudget } from "./budget";

const budget = { id: "example", required: ["working"], maxGrowthMiB: 16 };
function run(start: number, growth: number) {
  return ["before", "working", "after"].map((label) => ({
    label,
    memory: {
      heapUsed: (start + (label === "working" ? growth : 0)) * 1024 ** 2,
    },
  }));
}

it("rejects repeated growth even when the final sample returns to baseline", () => {
  expect(() =>
    checkBudget(budget, [run(10, 17), run(20, 18), run(30, 0)]),
  ).toThrow("17.00 MiB");
});

it("uses per-run deltas and tolerates one outlier", () => {
  expect(
    checkBudget(budget, [run(10, 100), run(90, 16), run(20, 1)]),
  ).toContain("16.00 MiB");
});

it("fails on a single missing checkpoint", () => {
  const normal = run(10, 0);
  expect(() =>
    checkBudget(budget, [normal, normal.slice(0, 1), normal]),
  ).toThrow("run 2 missed checkpoint working");
});
