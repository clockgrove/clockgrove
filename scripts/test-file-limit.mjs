// Every test config loads this module. Vitest's stack hook order measures from the first beforeAll
// through the last afterAll, excluding file collection. The owner sets tier defaults and named
// file allowances in scripts/test-file-limit.json (docs/runbooks/testing.md).
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, aroundEach, beforeAll } from "vitest";
import { withDatabaseTestContext } from "./database/test-context.mjs";
import { fileBudgetSeconds, TIER_LIST, tierEntry } from "./test-tiers.mjs";

// Concurrent tests share Vitest's global current test; the hook's context belongs to this run.
aroundEach((runTest, context) => withDatabaseTestContext(runTest, context));

const root = path.resolve(import.meta.dirname, "..");
const budgets = JSON.parse(readFileSync(path.join(root, "scripts/test-file-limit.json"), "utf8"));
// Long simulation runs are named nightly benchmarks, exempt from the limit as a class (owner
// decision, 2026-12-01, issue 580): a *.long-run.test.* file is bounded by its own budget and its
// config's timeouts, not by the per-file limit. scripts/check-test-file-limit.mjs holds the same
// pattern.
export const LONG_RUN_FILE = /\.long-run\.test\.[cm]?[jt]s$/u;
let started = performance.now();

beforeAll(() => {
  started = performance.now();
});

// biome-ignore lint/correctness/noEmptyPattern: Vitest parses the first argument as a fixture pattern.
afterAll(({}, suite) => {
  const seconds = (performance.now() - started) / 1000;
  const filepath = suite.file?.filepath ?? suite.filepath;
  const file = path.relative(root, filepath).replaceAll("\\", "/");
  // A file outside the checkout (a test's own temporary fixture) has no tier list.
  const entry = file.startsWith("../") ? undefined : tierEntry(filepath);
  if (!entry && !file.startsWith("../"))
    throw new Error(
      `${file} has no tier: list it, with its tier and claim, in its package's ${TIER_LIST} (docs/runbooks/testing.md)`,
    );
  if (LONG_RUN_FILE.test(file)) return;
  const budget = fileBudgetSeconds(file, entry?.tier, budgets);
  if (seconds > budget)
    throw new Error(
      `${file} took ${seconds.toFixed(1)} s, over the ${budget} s per-file budget of ${entry ? `tier ${entry.tier}` : "a test file"} (docs/runbooks/testing.md)`,
    );
});
