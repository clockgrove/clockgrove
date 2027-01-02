import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { label, maxima, printWork, workKey } from "../database-work.mjs";
import { databaseRuns, regressions } from "../test-timings.mjs";

const read = async (file) => JSON.parse(await readFile(file, "utf8"));

// Use the same share declarations as tier1-balance, plus the dynamic long-run plan.
export function expectedShares(workflow, lanes, run, attempt) {
  const shares = (job) =>
    JSON.parse(
      /^ +share: (\[.*\])$/mu.exec(workflow.split(`\n  ${job}:\n`)[1].split("\n    steps:")[0])[1],
    );
  const id = `${run}-${attempt}`;
  return [
    ...shares("tier1").map((share) => `test-timings-tier1-${id}-${share}`),
    ...[
      ...shares("runtime").map((share) => `runtime-${share}`),
      ...lanes.map((lane) => `long-run-${lane}`),
      "qualification-commands",
      "wave1-long-runs",
      "wave3-load-curves",
      "wave7-local",
      "wave8-local",
    ].map((share) => `test-timings-tier2-${id}-${share}`),
  ];
}

export function pairedRuns(first, second) {
  const samples = [first, second].map((rows) => new Map(rows.map((row) => [workKey(row), row])));
  return maxima([...first, ...second]).map((row) => {
    const values = samples.map((sample) => sample.get(workKey(row))?.trips);
    const low = Math.min(...values.filter((value) => value !== undefined));
    console.log(values[0] === values[1] ? "steady" : "varies", ...values, label(row));
    return { ...row, low };
  });
}

export async function nightlyTrips(directory, output, baseline, shares) {
  const folders = new Set(await readdir(directory));
  const samples = [];
  for (const prefix of ["", "repeat-"]) {
    const reports = [];
    for (const share of shares) {
      const folder = prefix + share;
      assert(folders.delete(folder), `Missing ${folder}. Rerun all qualification jobs together.`);
      const report = await read(path.join(directory, folder, "timings.json"));
      // Some qualification commands don't run Vitest.
      assert(!report.errors && (report.complete || !report.files.length), `Incomplete ${folder}`);
      reports.push(report);
    }
    const rows = databaseRuns(reports);
    assert(
      rows.some((row) => row.kind === "player"),
      "No player database work in nightly reports",
    );
    samples.push(rows);
  }
  assert.equal(folders.size, 0, `Unexpected timing shares: ${[...folders].join(", ")}`);
  const current = pairedRuns(...samples);
  printWork(current);
  if (baseline) {
    const previous = await read(baseline);
    assert(
      previous.some((row) => row.kind === "player"),
      "No player database work in baseline",
    );
    const failures = regressions(previous, current);
    if (failures.length) throw new Error(failures.join("\n"));
    // A draw inside a known range is not evidence of an improvement.
    const prior = new Map(previous.map((row) => [workKey(row), row]));
    for (const row of current) {
      const old = prior.get(workKey(row));
      if (old && row.low <= old.trips && row.trips >= old.low) {
        row.low = Math.min(old.low, row.low);
        if (old.trips > row.trips) Object.assign(row, { trips: old.trips, flights: old.flights });
      }
    }
  } else console.log("First night with database work evidence. Seeding the reference.");
  await writeFile(output, JSON.stringify(current));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [directory, output, baseline] = process.argv.slice(2);
  await nightlyTrips(
    directory,
    output,
    baseline,
    expectedShares(
      await readFile(".github/workflows/qualification.yml", "utf8"),
      JSON.parse(process.env.LONG_RUN_LANES),
      process.env.GITHUB_RUN_ID,
      process.env.GITHUB_RUN_ATTEMPT,
    ),
  );
}
