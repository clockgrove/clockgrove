// Runtime timings (issue 723): reads a `test:runtime` Vitest JSON report and prints the median
// time of the "native" files (those whose source launches a native world owner, the rule
// apps/runtime/vitest.runtime.config.ts uses for its `native` project) and the five slowest files.
// Usage: node scripts/runtime-timings.mjs <report.json>
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runsNativeWorldOwner } from "./test-tiers.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** True when the file at `file` exists and calls the native world owner. */
export function isNativeFile(file) {
  try {
    return runsNativeWorldOwner(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

/** Native file count, median native time and the five slowest files (ms) of a Vitest JSON report. */
export function runtimeTimings(report, isNative = isNativeFile) {
  const files = report.testResults.map(({ name, startTime, endTime }) => ({
    name,
    ms: endTime - startTime,
    native: isNative(name),
  }));
  const native = files
    .filter((file) => file.native)
    .map((file) => file.ms)
    .sort((a, b) => a - b);
  const mid = Math.floor(native.length / 2);
  const median =
    native.length === 0
      ? null
      : native.length % 2
        ? native[mid]
        : (native[mid - 1] + native[mid]) / 2;
  const slowest = [...files].sort((a, b) => b.ms - a.ms).slice(0, 5);
  return { nativeCount: native.length, median, slowest };
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

function display(file) {
  const relative = path.relative(ROOT, file);
  return relative.startsWith("..") || path.isAbsolute(relative) ? file : relative;
}

function main(argv) {
  if (argv.length !== 1) {
    console.error("usage: node scripts/runtime-timings.mjs <report.json>");
    return 2;
  }
  const { nativeCount, median, slowest } = runtimeTimings(
    JSON.parse(readFileSync(argv[0], "utf8")),
  );
  if (nativeCount === 0) {
    console.error(`no native file in ${argv[0]}`);
    return 1;
  }
  const lines = [`native files: ${nativeCount}, median ${seconds(median)}`, "slowest files:"];
  for (const file of slowest) {
    lines.push(
      `  ${seconds(file.ms)}  ${file.native ? "native" : "other "}  ${display(file.name)}`,
    );
  }
  console.log(lines.join("\n"));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
