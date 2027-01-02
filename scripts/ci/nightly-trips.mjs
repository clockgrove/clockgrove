import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { printWork } from "../database-work.mjs";
import { databaseRuns, regressions } from "../test-timings.mjs";

const read = async (file) => JSON.parse(await readFile(file, "utf8"));
export async function nightlyTrips(directory, output, baseline) {
  const paths = (await readdir(directory, { recursive: true })).filter(
    (file) => path.basename(file) === "timings.json",
  );
  const reports = await Promise.all(paths.map((file) => read(path.join(directory, file))));
  for (const report of reports) {
    // Some qualification commands don't run Vitest. Never treat an interrupted run as removals.
    assert(
      !report.errors && (report.complete || !report.files.length),
      "Incomplete test timing evidence",
    );
  }
  const current = databaseRuns(reports);
  assert(
    current.some((row) => row.kind === "player"),
    "No player database work in nightly reports",
  );
  printWork(current);
  if (baseline) {
    const previous = await read(baseline);
    assert(
      previous.some((row) => row.kind === "player"),
      "No player database work in baseline",
    );
    const failures = regressions(previous, current);
    if (failures.length) throw new Error(failures.join("\n"));
  } else console.log("First night with database work evidence. Seeding the reference.");
  await writeFile(output, JSON.stringify(current));
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  await nightlyTrips(...process.argv.slice(2));
