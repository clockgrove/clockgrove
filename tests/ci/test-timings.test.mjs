import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { compareTimings } from "../../scripts/test-timings.mjs";

it("ranks every file change and reports changed versions from two plain artifacts", () => {
  const before = {
    complete: true,
    versions: { node: "24.21.0", postgresql: "18.1", retired: "1" },
    files: [
      { file: "slow.test.ts", seconds: 2, result: "passed" },
      { file: "fast.test.ts", seconds: 3, result: "passed" },
      { file: "same.test.ts", seconds: 1, result: "passed" },
      { file: "gone.test.ts", seconds: 4, result: "passed" },
    ],
  };
  const after = {
    complete: false,
    versions: { node: "24.21.0", postgresql: "18.2", added: "2" },
    files: [
      { file: "fast.test.ts", seconds: 2, result: "passed" },
      { file: "slow.test.ts", seconds: 17, result: "failed" },
      { file: "same.test.ts", seconds: 1, result: "skipped" },
      { file: "new.test.ts", seconds: 5, result: "passed" },
    ],
  };
  const expected =
    "WARNING: after artifact is incomplete; missing files are not zero-duration runs.\n" +
    "File changes (ranked by increase):\n" +
    "+15.000 s  slow.test.ts  2.000 -> 17.000 s  passed -> failed\n" +
    "+0.000 s  same.test.ts  1.000 -> 1.000 s  passed -> skipped\n" +
    "-1.000 s  fast.test.ts  3.000 -> 2.000 s  passed -> passed\n" +
    "missing  gone.test.ts  previously 4.000 s  passed\n" +
    "new  new.test.ts  5.000 s  passed\n" +
    "Version changes:\nadded: (missing) -> 2\npostgresql: 18.1 -> 18.2\nretired: 1 -> (missing)\n";
  expect(compareTimings(before, after)).toBe(expected);
  const directory = mkdtempSync(path.join(tmpdir(), "test-timings-"));
  try {
    const paths = [before, after].map((artifact, index) => {
      const file = path.join(directory, `${index}.json`);
      writeFileSync(file, JSON.stringify(artifact));
      return file;
    });
    const script = fileURLToPath(new URL("../../scripts/test-timings.mjs", import.meta.url));
    expect(execFileSync(process.execPath, [script, ...paths], { encoding: "utf8" })).toBe(expected);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("identifies pending and queued observations without ranking unfinished durations", () => {
  const before = {
    complete: false,
    versions: {},
    files: [
      { file: "after-pending", seconds: 17, result: "passed" },
      { file: "after-queued", seconds: 17, result: "failed" },
      { file: "before-pending", seconds: 0, result: "pending" },
      { file: "before-queued", seconds: 0, result: "queued" },
      { file: "missing-queued", seconds: 0, result: "queued" },
    ],
  };
  const after = {
    complete: false,
    versions: {},
    files: [
      { file: "after-pending", seconds: 0, result: "pending" },
      { file: "after-queued", seconds: 0, result: "queued" },
      { file: "before-pending", seconds: 17, result: "passed" },
      { file: "before-queued", seconds: 17, result: "passed" },
      { file: "new-pending", seconds: 0, result: "pending" },
    ],
  };
  expect(compareTimings(before, after)).toBe(
    "WARNING: before artifact is incomplete; missing files are not zero-duration runs.\n" +
      "WARNING: after artifact is incomplete; missing files are not zero-duration runs.\n" +
      "File changes (ranked by increase):\n" +
      "unfinished  after-pending  before: passed; after: pending\n" +
      "unfinished  after-queued  before: failed; after: queued\n" +
      "unfinished  before-pending  before: pending; after: passed\n" +
      "unfinished  before-queued  before: queued; after: passed\n" +
      "unfinished  missing-queued  before: queued; after: (missing)\n" +
      "unfinished  new-pending  before: (missing); after: pending\n" +
      "Version changes:\nnone\n",
  );
});
