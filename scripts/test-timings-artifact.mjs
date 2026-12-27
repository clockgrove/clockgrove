import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
export async function assembleTimings(directory) {
  const facts = await json(path.join(directory, "versions.json"));
  Object.assign(facts, await toolchainVersions());
  const files = new Map();
  const failures = [];
  let complete = true;
  let errors = 0;
  const reports = (await readdir(directory)).filter((name) => /^run-.*\.json$/u.test(name)).sort();
  const severity = { passed: 0, skipped: 1, pending: 2, queued: 2, failed: 3 };
  for (const name of reports) {
    const report = await json(path.join(directory, name));
    complete &&= report.complete;
    errors += report.errors;
    for (const { failedTests, ...observation } of report.files) {
      if (failedTests) failures.push({ file: observation.file, tests: failedTests });
      const prior = files.get(observation.file);
      files.set(
        observation.file,
        prior
          ? {
              file: observation.file,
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
  const artifact = {
    ...facts,
    complete: complete && reports.length > 0,
    errors,
    failures,
    files: [...files.values()].sort((a, b) => a.file.localeCompare(b.file)),
  };
  await put(path.join(directory, "timings.json"), artifact);
  return artifact;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, directory] = process.argv.slice(2);
  if (!directory || !["init", "assemble"].includes(mode))
    throw new Error("usage: node scripts/test-timings-artifact.mjs <init|assemble> <directory>");
  if (mode === "init") await initializeTimings(directory);
  else await assembleTimings(directory);
}
