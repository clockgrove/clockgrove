// Called only by Qualification's scheduled report and the cave's trusted admission step.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertCommitOnMain } from "./candidate-on-main.mjs";
import { publicationBodies } from "./red-tier-report.mjs";
import { CLOCKGROVE_REPOSITORY } from "./world-release.mjs";

const gh = (args, input) => execFileSync("gh", args, { encoding: "utf8", input }).trim();
const api = (suffix, projection = ".") =>
  JSON.parse(gh(["api", `repos/${CLOCKGROVE_REPOSITORY}/${suffix}`, "--jq", projection]));
function* greenRuns(event) {
  for (let page = 1; ; page++) {
    const runs = api(
      `actions/workflows/qualification.yml/runs?branch=main&event=${event}&status=success&per_page=100&page=${page}`,
      ".workflow_runs | map({id, run_attempt, run_number, head_sha, display_title, html_url, repository: .head_repository.full_name})",
    );
    yield* runs;
    if (runs.length < 100) return;
  }
}

// Admission uses the trusted main checkout, before dependencies are installed.
const workflow = readFileSync(
  new URL("../../.github/workflows/qualification.yml", import.meta.url),
  "utf8",
);
export const tier1Shares = JSON.parse(
  /^ {2}tier1:\n(?: .*\n)*? +share: (\[\d.*\])$/mu.exec(workflow)[1],
);
assert(tier1Shares.length > 0 && tier1Shares.every((share, index) => share === index + 1));

export function passedShares(jobs, sha) {
  return tier1Shares.every((index) =>
    jobs.some(
      (job) =>
        job.name === `tier1 (${index}/${tier1Shares.length}) ${sha}` &&
        job.conclusion === "success",
    ),
  );
}

// Comparisons can include a large patch. Admission only needs the ancestry fields.
const readAncestry = (suffix) =>
  api(
    suffix,
    suffix.startsWith("compare/")
      ? "{status, merge_base_commit: {sha: .merge_base_commit.sha}}"
      : "{commit: {sha: .commit.sha}}",
  );
async function admit(sha) {
  await assertCommitOnMain(readAncestry, sha);
  for (const run of greenRuns("workflow_dispatch")) {
    if (
      run.display_title !== "Qualification (only tier1)" ||
      run.repository !== CLOCKGROVE_REPOSITORY
    )
      continue;
    const { jobs } = api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
    if (!passedShares(jobs, sha)) continue;
    await assertCommitOnMain(readAncestry, run.head_sha);
    console.log(`Tier 1 passed for ${sha} in ${run.html_url}`);
    return;
  }
  throw new Error(
    `Dispatch Qualification on main with only=tier1 and commit=${sha} before deploying the cave`,
  );
}

function merges(sha) {
  for (const run of greenRuns("schedule")) {
    if (run.run_number >= Number(process.env.GITHUB_RUN_NUMBER)) continue;
    const range = `${run.head_sha}...${sha}`;
    const numbers = new Set();
    for (let page = 1; ; page++) {
      const commits = api(`compare/${range}?per_page=100&page=${page}`, ".commits | map(.sha)");
      for (const commit of commits) {
        const merged = api(
          `commits/${commit}/pulls?per_page=100`,
          'map(select(.base.ref == "main" and .merged_at) | {number, merge_commit_sha})',
        );
        for (const pr of merged) if (pr.merge_commit_sha === commit) numbers.add(pr.number);
      }
      if (commits.length < 100) break;
    }
    return `PRs merged since the last green night (${range}): ${[...numbers].map((n) => "#" + n).join(", ") || "none"}`;
  }
  return "No earlier successful scheduled Qualification found.";
}

function failures() {
  const directory = mkdtempSync(path.join(tmpdir(), "tier1-"));
  const { GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt } = process.env;
  const lines = [];
  try {
    gh([
      "run",
      "download",
      id,
      "--repo",
      CLOCKGROVE_REPOSITORY,
      "--pattern",
      `test-timings-tier1-${id}-${attempt}-*`,
      "--dir",
      directory,
    ]);
    for (const folder of readdirSync(directory)) {
      if (!folder.startsWith(`test-timings-tier1-${id}-${attempt}-`)) continue;
      const artifact = JSON.parse(
        readFileSync(path.join(directory, folder, "timings.json"), "utf8"),
      );
      for (const { file, result, failures } of artifact.files) {
        if (result === "failed") {
          for (const name of failures?.length ? failures : ["module failure"])
            lines.push(`    ${file} — ${name.replaceAll(/\s+/gu, " ")}`);
        }
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  return lines.join("\n") || "No failed test recorded. Check the run for infrastructure errors.";
}

function report() {
  assert.equal(process.env.GITHUB_REPOSITORY, CLOCKGROVE_REPOSITORY);
  const sha = process.env.GITHUB_SHA;
  const body = [
    `Tier 1 failed on ${sha}. Repair urgently. Other merges may continue.\n${process.env.RUN_URL}`,
  ];
  for (const section of [failures, merges]) {
    try {
      body.push(section(sha));
    } catch {
      console.error(`Cannot collect ${section.name} for ${sha}`);
      body.push(`${section.name} unavailable. See run log.`);
    }
  }
  const label = "tier1-red";
  const repo = ["--repo", CLOCKGROVE_REPOSITORY];
  let issue = gh([
    "issue",
    "list",
    ...repo,
    "--state",
    "open",
    "--label",
    label,
    "--json",
    "number",
    "--jq",
    ".[0].number // empty",
  ]);
  const parts = publicationBodies(body.join("\n\n"));
  if (!issue) {
    gh(["label", "create", label, ...repo, "--color", "B60205", "--force"]);
    issue = gh(
      ["api", `repos/${CLOCKGROVE_REPOSITORY}/issues`, "--input", "-", "--jq", ".number"],
      JSON.stringify({
        title: "Tier 1 tests failed on main",
        type: "Bug",
        labels: [label, "P0"],
        body: parts.shift(),
      }),
    );
  }
  for (const part of parts) gh(["issue", "comment", issue, ...repo, "--body-file", "-"], part);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "report") report();
  else {
    assert.equal(process.argv[2], "admit");
    await admit(process.env.CANDIDATE);
  }
}
