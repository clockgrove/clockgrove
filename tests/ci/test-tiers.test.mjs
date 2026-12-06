// The tier lists' budgets (docs/runbooks/testing.md, "Test tiers"), from the seconds each list
// records. The budgets are the issue 726 figures, written here independently of the lists.
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import {
  allTierEntries,
  root,
  tierBudgetProblems,
  tierListDirectories,
} from "../../scripts/test-tiers.mjs";

it("holds every listed file within its tier's per-file budget and each tier within its total", () => {
  const budgets = JSON.parse(readFileSync(path.join(root, "scripts/test-file-limit.json"), "utf8"));
  expect(budgets.tierSeconds).toEqual({ 0: 15, 1: 60, 2: 60 });
  expect(budgets.tierTotalSeconds).toEqual({ 1: 600, 2: 3600 });
  expect(tierBudgetProblems(allTierEntries(tierListDirectories()), budgets)).toEqual([]);
  expect(
    tierBudgetProblems(
      [
        ["a/x.test.ts", { tier: 0, seconds: 15.1 }],
        ["a/y.test.ts", { tier: 1, seconds: 60 }],
        ["a/z.long-run.test.ts", { tier: 2, seconds: 3601 }],
      ],
      budgets,
    ),
  ).toEqual([
    "a/x.test.ts: 15.1 s, over tier 0's 15 s per file",
    "tier 2: 3601 s in total, over its 3600 s",
  ]);
});
