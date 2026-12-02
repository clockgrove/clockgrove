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
// Capture mode is not a test run: scripts/capture-world.mjs and qualify:wave4 (manual dispatch) drive
// the golden-states journey through its full approval matrix (13 states x 3 viewports x 2 backends
// with tier captures), which this limit does not bound (owner decision, 2026-12-02, issue 578).
// Every CI run, Quality and nightly Qualification, checks that file like any other.
const CAPTURE_MATRIX_FILE = "tests/visual/golden-states.journey.browser.test.mjs";
// Long simulation runs are named nightly benchmarks, exempt from the limit as a class (owner
// decision, 2026-12-01, issue 580): a *.long-run.test.* file is bounded by its own budget and its
// config's timeouts, not by the per-file limit. scripts/check-test-file-limit.mjs holds the same
// pattern and refuses such a file on the exception list.
export const LONG_RUN_FILE = /\.long-run\.test\.[cm]?[jt]s$/u;
const captureRun = [
  "CLOCKGROVE_CAPTURE_PACK",
  "CLOCKGROVE_CAPTURE_OUT",
  "CLOCKGROVE_WAVE4_EVIDENCE",
].some((name) => process.env[name] !== undefined);
let started = performance.now();

beforeAll(() => {
  started = performance.now();
});

// biome-ignore lint/correctness/noEmptyPattern: Vitest parses the first argument as a fixture pattern.
afterAll(({}, suite) => {
  const seconds = (performance.now() - started) / 1000;
  const file = path.relative(root, suite.file?.filepath ?? suite.filepath).replaceAll("\\", "/");
  if (captureRun && file === CAPTURE_MATRIX_FILE) return;
  if (LONG_RUN_FILE.test(file)) return;
  if (seconds > limitSeconds && !exceptions.includes(file))
    throw new Error(
      `${file} took ${seconds.toFixed(1)} s, over the ${limitSeconds} s per-file limit (docs/runbooks/testing.md)`,
    );
});
