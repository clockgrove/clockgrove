// Called only by Qualification and the cave's trusted admission step.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertCommitOnMain } from "./candidate-on-main.mjs";
import { ready, reconcile } from "./tier1-repair.mjs";
import { failedTests, history, trace } from "./tier1-trace.mjs";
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

// The matrix reports its own size, including for runs before a change in share count.
function firstShare(jobs) {
  return jobs
    .map((job) => /^tier1 \(1\/([1-9]\d*)\) ([a-f0-9]{40})$/u.exec(job.name))
    .find(Boolean);
}

export function passedShares(jobs, sha) {
  const first = firstShare(jobs);
  if (!first || first[2] !== sha) return false;
  const count = Number(first[1]);
  if (count > jobs.length) return false;
  const passed = new Set(jobs.filter((job) => job.conclusion === "success").map((job) => job.name));
  for (let index = 1; index <= count; index++) {
    if (!passed.has(`tier1 (${index}/${count}) ${sha}`)) return false;
  }
  return true;
}

// Comparisons can include a large patch. Ancestry checks only need the ancestry fields.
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

// A red non-tier job does not erase a passing tier 1 baseline. For a
// pinned dispatch the job names, not the workflow head, identify that baseline.
function* passingRuns(filter, before = Infinity) {
  for (let page = 1; ; page++) {
    const runs = api(
      `actions/workflows/qualification.yml/runs?branch=main&${filter}&per_page=100&page=${page}`,
      ".workflow_runs | map({id,run_attempt,run_number,display_title,repository:.head_repository.full_name})",
    );
    for (const run of runs) {
      if (
        run.repository !== CLOCKGROVE_REPOSITORY ||
        run.run_number >= before ||
        !["Qualification", "Qualification (only tier1)", "Tier 1 verification"].includes(
          run.display_title,
        )
      )
        continue;
      const jobs = api(
        `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
        ".jobs | map({name,conclusion})",
      );
      const sha = firstShare(jobs)?.[2];
      if (sha && passedShares(jobs, sha)) yield { run, sha };
    }
    if (runs.length < 100) return;
  }
}

function* baselines() {
  for (const { sha } of passingRuns("status=completed", Number(process.env.GITHUB_RUN_NUMBER)))
    yield sha;
}

function repaired(failed) {
  const tip = readAncestry("branches/main").commit.sha;
  if (tip === failed) return false;

  // Pinned shares must be ancestors of their workflow head. Only heads on
  // main beyond the failure can therefore contain a qualifying pass.
  const heads = new Set();
  for (let page = 1; ; page++) {
    const commits = api(
      `compare/${failed}...${tip}?per_page=100&page=${page}`,
      ".commits | map(.sha)",
    );
    for (const sha of commits) heads.add(sha);
    if (commits.length < 100) break;
  }
  for (const head of [...heads].reverse()) {
    for (const { run, sha } of passingRuns(`head_sha=${head}`)) {
      // The comparison can also list commits merged from a side branch.
      if (!heads.has(sha)) continue;
      const comparison = readAncestry(`compare/${failed}...${sha}`);
      if (comparison.status !== "ahead" || comparison.merge_base_commit.sha !== failed) continue;
      console.log(
        `Skipping failure on ${failed}: tier 1 passed on ${sha} in run ${run.id} (attempt ${run.run_attempt})`,
      );
      return true;
    }
  }
  return false;
}

function failures() {
  const directory = mkdtempSync(path.join(tmpdir(), "tier1-"));
  const { GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt } = process.env;
  const artifacts = [];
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
    // gh may flatten a single matching artifact.
    if (existsSync(path.join(directory, "timings.json")))
      return failedTests([JSON.parse(readFileSync(path.join(directory, "timings.json"), "utf8"))]);
    for (const folder of readdirSync(directory)) {
      if (!folder.startsWith(`test-timings-tier1-${id}-${attempt}-`)) continue;
      const artifact = JSON.parse(
        readFileSync(path.join(directory, folder, "timings.json"), "utf8"),
      );
      artifacts.push(artifact);
    }
    return failedTests(artifacts);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function write(method, suffix, body) {
  return JSON.parse(
    gh(
      [
        "api",
        "--method",
        method,
        `repos/${CLOCKGROVE_REPOSITORY}/${suffix}`,
        "--input",
        "-",
        "--jq",
        ".number // .id",
      ],
      JSON.stringify(body),
    ),
  );
}
const github = {
  alert: () => api("issues?labels=tier1-red&state=open", "map(select(.pull_request == null))")[0],
  read: (number) => api(`issues/${number}`),
  *timeline(number) {
    for (let page = 1; ; page++) {
      const events = api(`issues/${number}/timeline?per_page=100&page=${page}`);
      yield* events;
      if (events.length < 100) return;
    }
  },
  context(number) {
    try {
      return github.read(number);
    } catch {
      return undefined;
    }
  },
  create(body) {
    for (const label of body.labels.filter((name) => name.startsWith("tier1-")))
      gh([
        "label",
        "create",
        label,
        "--repo",
        CLOCKGROVE_REPOSITORY,
        "--color",
        "B60205",
        "--force",
      ]);
    return write("POST", "issues", body);
  },
  update: (number, body) => write("PATCH", `issues/${number}`, body),
  comment: (number, body) => write("POST", `issues/${number}/comments`, { body }),
};

function main(mode) {
  const {
    GITHUB_REPOSITORY,
    GITHUB_REF,
    GITHUB_SHA,
    GITHUB_RUN_ATTEMPT,
    RUN_URL,
    TESTED_SHA = GITHUB_SHA,
    RESULT = "failure",
    VERIFICATION,
  } = process.env;
  assert.equal(GITHUB_REPOSITORY, CLOCKGROVE_REPOSITORY);
  assert.equal(GITHUB_REF, "refs/heads/main");
  if (mode === "pending") {
    const alert = github.alert();
    // A queued schedule may predate the last repair. Let the next tick take it.
    if (ready(alert, github) && api("branches/main", "{sha:.commit.sha}").sha === GITHUB_SHA)
      console.log(Buffer.from(alert.body).toString("base64"));
    return;
  }
  if (mode === "trace") {
    assert.match(TESTED_SHA, /^[a-f0-9]{40}$/u);
    execFileSync("git", ["merge-base", "--is-ancestor", TESTED_SHA, GITHUB_SHA]);
    const tests = failures();
    if (!tests.length) return;
    const revisions = history(TESTED_SHA, baselines());
    delete process.env.GH_TOKEN;
    writeFileSync("diagnosis.json", JSON.stringify(trace(tests, revisions)));
    return;
  }
  assert.equal(mode, "report");
  assert(["failure", "success"].includes(RESULT));
  const sha = /^[a-f0-9]{40}$/u.test(TESTED_SHA) ? TESTED_SHA : GITHUB_SHA;
  let tests = [];
  if (RESULT === "failure") {
    const diagnosis = path.join(process.env.RUNNER_TEMP, "tier1", "diagnosis.json");
    try {
      tests = existsSync(diagnosis)
        ? JSON.parse(readFileSync(diagnosis, "utf8"))
        : failures().map((test) => ({ ...test, detail: "Trace unavailable. See run logs." }));
    } catch {
      console.error("Tier 1 evidence unavailable.");
    }
    try {
      if (repaired(sha)) return;
    } catch {
      console.error("Could not confirm a later tier 1 pass. Reporting the failure.");
    }
  }
  reconcile(
    {
      sha,
      result: RESULT,
      url: RUN_URL,
      attempt: GITHUB_RUN_ATTEMPT,
      verification: Buffer.from(VERIFICATION ?? "", "base64").toString(),
      tests,
    },
    github,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "admit") await admit(process.env.CANDIDATE);
  else main(process.argv[2]);
}
