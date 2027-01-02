import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { maxima } from "./database-work.mjs";
import { allTierEntries, tierListDirectories } from "./test-tiers.mjs";
import { toolchainVersions } from "./toolchain-versions.mjs";

const root = path.resolve(import.meta.dirname, "..");
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const put = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
export async function initializeTimings(directory) {
  await mkdir(directory, { recursive: true });
  await put(path.join(directory, "versions.json"), {
    ...(await toolchainVersions()),
    identity: {
      commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      runId: process.env.GITHUB_RUN_ID ?? null,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
      job: process.env.GITHUB_JOB ?? null,
      lane: process.env.CLOCKGROVE_TEST_TIMINGS_LANE ?? null,
    },
  });
}
// Compare the same per-file totals we publish, including files seen by multiple projects.
// A factor of two catches stale weights. Ignore differences under five seconds as noise.
function reportTier1Drift(files) {
  const entries = new Map(allTierEntries(tierListDirectories()));
  for (const { file, seconds, result } of files) {
    if (result !== "passed" && result !== "failed") continue;
    const declared = entries.get(file)?.seconds;
    if (
      !Number.isFinite(declared) ||
      (Math.abs(seconds - declared) >= 5 &&
        Math.max(seconds, declared) >= 2 * Math.min(seconds, declared))
    )
      console.warn(
        `Tier 1 timing drift: ${file} measured ${seconds.toFixed(1)} s, declared ${declared ?? "no"} s`,
      );
  }
}

export async function assembleTimings(directory) {
  const facts = await json(path.join(directory, "versions.json"));
  Object.assign(facts, await toolchainVersions());
  const files = new Map();
  let complete = true;
  let errors = 0;
  const names = await readdir(directory);
  const setup = await Promise.all(
    names
      .filter((name) => /^work-.*\.json$/u.test(name))
      .map((name) => json(path.join(directory, name))),
  );
  const reports = names.filter((name) => /^run-.*\.json$/u.test(name)).sort();
  const severity = { passed: 0, skipped: 1, pending: 2, queued: 2, failed: 3 };
  for (const name of reports) {
    const report = await json(path.join(directory, name));
    complete &&= report.complete;
    errors += report.errors;
    for (const observation of report.files) {
      const prior = files.get(observation.file);
      files.set(
        observation.file,
        prior
          ? {
              file: observation.file,
              ...((prior.work || observation.work) && {
                work: [...(prior.work ?? []), ...(observation.work ?? [])],
              }),
              ...((prior.failures || observation.failures) && {
                failures: [...(prior.failures ?? []), ...(observation.failures ?? [])],
              }),
              seconds: prior.seconds + observation.seconds,
              result:
                severity[prior.result] >= severity[observation.result]
                  ? prior.result
                  : observation.result,
            }
          : observation,
      );
    }
  }
  // A migration can run in a child checkout. Join its measurements to the
  // calling case even when that process finished before the test reporter.
  const standalone = [];
  for (const { file, ...row } of maxima(setup.flat())) {
    const observation = files.get(file);
    if (observation) (observation.work ??= []).push(row);
    else standalone.push({ file, ...row });
  }
  for (const observation of files.values())
    if (observation.work) observation.work = maxima(observation.work);
  const artifact = {
    ...facts,
    setup: standalone,
    complete: complete && reports.length > 0,
    errors,
    files: [...files.values()].sort((a, b) => a.file.localeCompare(b.file)),
  };
  await put(path.join(directory, "timings.json"), artifact);
  if (artifact.identity?.job === "tier1") reportTier1Drift(artifact.files);
  return artifact;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, directory] = process.argv.slice(2);
  if (!directory || !["init", "assemble"].includes(mode))
    throw new Error("usage: node scripts/test-timings-artifact.mjs <init|assemble> <directory>");
  if (mode === "init") await initializeTimings(directory);
  else await assembleTimings(directory);
}
