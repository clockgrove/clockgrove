import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Issue 723: the timings script reports the median native file time and the five slowest files.
const script = fileURLToPath(new URL("../../scripts/runtime-timings.mjs", import.meta.url));
const native = "runNativeWorldOwnerProcess({});";
const ordinary = "it('x', () => {});";
// [file, seconds, launcher source]: native times 10, 12, 13, 48.1 give a median of 12.5.
const FILES = [
  ["a", 10, native],
  ["b", 12, native],
  ["c", 13, native],
  ["d", 48.1, "elderKitJourney({});"],
  ["e", 30, ordinary],
  ["f", 1, ordinary],
  ["g", 2, ordinary],
];

it("prints the median native time and the five slowest files", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "runtime-timings-"));
  try {
    const testResults = FILES.map(([file, s, source]) => {
      const name = path.join(dir, `${file}.test.ts`);
      writeFileSync(name, source);
      return { name, startTime: 1_000, endTime: 1_000 + s * 1000, status: "passed" };
    });
    const report = path.join(dir, "report.json");
    writeFileSync(report, JSON.stringify({ testResults }));
    const out = execFileSync(process.execPath, [script, report], { encoding: "utf8" });
    const at = (file) => path.join(dir, `${file}.test.ts`);
    expect(out).toBe(
      `native files: 4, median 12.5 s\nslowest files:\n  48.1 s  native  ${at("d")}\n` +
        `  30.0 s  other   ${at("e")}\n  13.0 s  native  ${at("c")}\n` +
        `  12.0 s  native  ${at("b")}\n  10.0 s  native  ${at("a")}\n`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
