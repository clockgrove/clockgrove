// Per-file time limit (docs/runbooks/testing.md): no test file runs longer than 60 s. Every test
// config loads this module as a setup file, so its beforeAll runs first in each test file and its
// afterAll runs last (Vitest's default "stack" hook order). That span is the file's run time, the
// duration Vitest reports beside the file and the one the exception list was taken from; the file's
// import (collect) time is not in it. A file that took longer than scripts/test-file-limit.json
// allows fails, naming the file and its duration, unless the list's exceptions name it. scripts/check-test-file-limit.mjs keeps every config loading this
// module and lets the exception list only shrink.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const { limitSeconds, exceptions } = JSON.parse(
  readFileSync(path.join(root, "scripts/test-file-limit.json"), "utf8"),
);
// Long simulation runs are named nightly benchmarks, exempt from the limit as a class (owner
// decision, 2026-12-01, issue 580): a *.long-run.test.* file is bounded by its own budget and its
// config's timeouts, not by the per-file limit. scripts/check-test-file-limit.mjs holds the same
// pattern and refuses such a file on the exception list.
export const LONG_RUN_FILE = /\.long-run\.test\.[cm]?[jt]s$/u;
// `pnpm run goldens:regenerate` runs the conformance file over every scenario
// (CLOCKGROVE_CONFORMANCE_EVERY_SCENARIO), a command rather than a test run, like the capture runs.
const CONFORMANCE_FILE = "packages/simulator/test/conformance/conformance.test.ts";
const regenerateRun = process.env.CLOCKGROVE_CONFORMANCE_EVERY_SCENARIO === "1";
let started = performance.now();

beforeAll(() => {
  started = performance.now();
});

// biome-ignore lint/correctness/noEmptyPattern: Vitest parses the first argument as a fixture pattern.
afterAll(({}, suite) => {
  const seconds = (performance.now() - started) / 1000;
  const file = path.relative(root, suite.file?.filepath ?? suite.filepath).replaceAll("\\", "/");
  if (regenerateRun && file === CONFORMANCE_FILE) return;
  if (LONG_RUN_FILE.test(file)) return;
  if (seconds > limitSeconds && !exceptions.includes(file))
    throw new Error(
      `${file} took ${seconds.toFixed(1)} s, over the ${limitSeconds} s per-file limit (docs/runbooks/testing.md)`,
    );
});
