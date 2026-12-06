// Per-file time limit (docs/runbooks/testing.md): no test file runs longer than its tier allows, and
// none longer than 60 s. Every test config loads this module as a setup file, so its beforeAll runs
// first in each test file and its afterAll runs last (Vitest's default "stack" hook order). That span
// is the file's run time, the duration Vitest reports beside the file; the file's import (collect)
// time is not in it. A file over its tier's budget in scripts/test-file-limit.json fails, naming the
// file, its tier and its duration; a file of this repository that no tier list names fails too.
// scripts/check-test-file-limit.mjs keeps every config loading this module and the limits from rising.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll } from "vitest";
import { TIER_LIST, tierEntry } from "./test-tiers.mjs";

const root = path.resolve(import.meta.dirname, "..");
const { limitSeconds, tierSeconds } = JSON.parse(
  readFileSync(path.join(root, "scripts/test-file-limit.json"), "utf8"),
);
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
  const budget = entry ? tierSeconds[entry.tier] : limitSeconds;
  if (seconds > budget)
    throw new Error(
      `${file} took ${seconds.toFixed(1)} s, over the ${budget} s per-file budget of ${entry ? `tier ${entry.tier}` : "a test file"} (docs/runbooks/testing.md)`,
    );
});
