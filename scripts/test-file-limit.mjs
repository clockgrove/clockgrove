// Every test config loads this module. Vitest's stack hook order measures from the first beforeAll
// through the last afterAll, excluding file collection. The owner sets tier defaults and named
// file allowances in scripts/test-file-limit.json (docs/runbooks/testing.md).
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, aroundEach, beforeAll, vi } from "vitest";
import { withDatabaseTestContext } from "./database/test-context.mjs";
import {
  configTimeouts,
  fileBudgetSeconds,
  overrunFails,
  TIER_LIST,
  tierEntry,
  timeLimitsFail,
} from "./test-tiers.mjs";

// A time limit has a grace on GitHub's runners and only reports off them (scripts/test-tiers.mjs). This file
// runs before each test file registers its tests and hooks, which take their timeouts then, and
// Vitest restores the config after the file. Vitest exports no reader for the worker's config;
// tests/ci/test-tiers.test.mjs proves, in a child run, that the timeouts take effect.
vi.setConfig(configTimeouts(globalThis.__vitest_worker__?.config ?? {}));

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
  // A file past half its budget prints its measured time, so a run's log shows how close it runs.
  if (seconds <= budget) {
    if (seconds > budget / 2)
      console.log(`${file} ran ${seconds.toFixed(1)} s of its ${budget} s per-file budget`);
    return;
  }
  const over = `${file} took ${seconds.toFixed(1)} s, over the ${budget} s per-file budget of ${entry ? `tier ${entry.tier}` : "a test file"}`;
  if (overrunFails(seconds, budget)) throw new Error(`${over} (docs/runbooks/testing.md)`);
  const why = timeLimitsFail()
    ? "within the grace, so cut its time"
    : "time limits fail on GitHub runners only";
  console.warn(`${over}; reported, not failed: ${why} (docs/runbooks/testing.md)`);
});
