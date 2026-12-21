import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { maskedOutput, shownValue } from "../check-secrets.mjs";
import { admittedWorldDirectory, readWorld, worldEnvironments } from "../world/repository.mjs";
import { assertCommitOnMain } from "./candidate-on-main.mjs";
import { CLOCKGROVE_REPOSITORY } from "./world-release.mjs";

// Every failure leaves through the one masked exit point: an assertion shows only its message's
// first line, never the values it compared (a caller-supplied candidate, say).
async function main() {
  // Runs only in the reusable world deploy and retire workflows, never in PR jobs.
  const environment = process.env;
  const mode = process.argv[2];
  if (mode !== "--admit-environment" && mode !== "--admit-retirement") {
    console.error(
      "usage: select-candidate.mjs --admit-environment <name> ... | --admit-retirement <name> --world <dir>",
    );
    process.exit(2);
  }
  assert(environment.GITHUB_TOKEN?.trim(), "deployment admission: missing GITHUB_TOKEN");
  // A world deploys only an environment it declares, and only behind one required reviewer on the
  // world repository's GitHub environment of that name.
  const admitEnvironment = async (world, target) => {
    assert(
      (await worldEnvironments(world)).includes(target),
      `deployment admission: ${world.id} does not enable ${shownValue(target)}`,
    );
    const label = `deployment admission: ${target}`;
    let setup;
    try {
      const response = await fetch(
        `${environment.GITHUB_API_URL}/repos/${environment.GITHUB_REPOSITORY}/environments/${encodeURIComponent(target)}`,
        {
          method: "GET",
          redirect: "error",
          headers: {
            authorization: `Bearer ${environment.GITHUB_TOKEN}`,
            accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          signal: AbortSignal.timeout(30_000),
        },
      );
      assert(response.ok, `${label} environment missing or inaccessible (HTTP ${response.status})`);
      setup = await response.json();
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      throw new Error(`${label} environment lookup unavailable or malformed`);
    }
    assert(
      setup?.name === target &&
        Number.isSafeInteger(setup.id) &&
        setup.id > 0 &&
        Array.isArray(setup.protection_rules),
      `${label} environment identity or protection configuration malformed`,
    );
    for (const rule of setup.protection_rules) {
      assert(
        rule &&
          Number.isSafeInteger(rule.id) &&
          rule.id > 0 &&
          ["required_reviewers", "wait_timer", "branch_policy"].includes(rule.type),
        `${label} protection configuration unknown or malformed`,
      );
      if (rule.type === "required_reviewers")
        assert(
          typeof rule.prevent_self_review === "boolean" &&
            Array.isArray(rule.reviewers) &&
            rule.reviewers.length > 0 &&
            rule.reviewers.length <= 6 &&
            rule.reviewers.every(
              (entry) =>
                ["User", "Team"].includes(entry?.type) &&
                Number.isSafeInteger(entry.reviewer?.id) &&
                entry.reviewer.id > 0,
            ),
          `${label} required approval configuration malformed`,
        );
      if (rule.type === "wait_timer")
        assert(
          Number.isSafeInteger(rule.wait_timer) && rule.wait_timer >= 0 && rule.wait_timer <= 43200,
          `${label} wait timer configuration malformed`,
        );
      if (rule.type === "branch_policy")
        assert(
          typeof setup.deployment_branch_policy?.protected_branches === "boolean" &&
            typeof setup.deployment_branch_policy?.custom_branch_policies === "boolean",
          `${label} branch protection configuration malformed`,
        );
    }
    assert(
      setup.protection_rules.filter((rule) => rule.type === "required_reviewers").length === 1,
      `${label} required approval protection missing or ambiguous`,
    );
  };
  // `api(repository, token)(suffix)` reads `repos/<repository>/<suffix>` with that token.
  const api = (repository, token) => async (suffix) => {
    const response = await fetch(`${environment.GITHUB_API_URL}/repos/${repository}/${suffix}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
      },
    });
    assert(response.ok, "candidate selection: authenticated CI metadata unavailable");
    return response.json();
  };
  // A page boundary must never hide another matching upload or the quality job.
  const list = async (read, path, key) => {
    const items = [];
    let total;
    for (let page = 1; ; page++) {
      const body = await read(`${path}/${key}?per_page=100&page=${page}`);
      total ??= body.total_count;
      assert(
        Number.isSafeInteger(total) && total === body.total_count && Array.isArray(body[key]),
        `invalid or changing Quality ${key} list`,
      );
      items.push(...body[key]);
      if (items.length === total) return items;
      assert(body[key].length && items.length < total, `incomplete Quality ${key} list`);
    }
  };
  // A qualified candidate, read from Clockgrove's repository through the API: a successful dispatched
  // Quality run on main (a cut release candidate) whose commit is on main, its quality job passed, and
  // its selected unexpired quality-evidence artifact. Returns the run and that artifact.
  const qualifiedRun = async (repository, token, runId, artifactId) => {
    assert(/^\d+$/u.test(runId ?? ""), "missing qualified Quality run ID");
    const read = api(repository, token);
    const run = await read(`actions/runs/${runId}`);
    assert.equal(run.path, ".github/workflows/quality.yml", "candidate must come from Quality");
    // A release candidate is cut by dispatching Quality on main; only that run builds the receipts,
    // the evidence manifest and the immutable candidate (issue 725). Pushes and pull requests build none.
    assert.equal(
      run.event,
      "workflow_dispatch",
      "candidate requires a cut release candidate: a dispatched Quality run on main",
    );
    assert.equal(run.head_branch, "main", "candidate requires main qualification");
    assert.equal(run.head_repository?.full_name, repository, "candidate repository mismatch");
    assert.equal(run.conclusion, "success", "candidate Quality run did not pass");
    assert.equal(run.status, "completed", "candidate Quality run incomplete");
    assert(/^[a-f0-9]{40}$/u.test(run.head_sha), "invalid candidate commit");
    await assertCommitOnMain(read, run.head_sha);
    assert(Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0, "invalid Quality attempt");
    const path = `actions/runs/${runId}`;
    const jobs = await list(read, `${path}/attempts/${run.run_attempt}`, "jobs");
    const quality = jobs.find((job) => job.name === "quality" && job.conclusion === "success");
    assert(quality, "required quality job did not pass");

    // GitHub lists artifacts across attempts without their attempt number. Only the quality
    // job uploads quality-evidence, and it can do so before a failed final gate.
    const start = Date.parse(quality.started_at);
    const end = Date.parse(quality.completed_at);
    assert(start <= end, "invalid quality job timestamps");
    const artifacts = await list(read, path, "artifacts");
    const candidates = artifactId
      ? artifacts.filter((artifact) => String(artifact.id) === artifactId)
      : artifacts.filter((artifact) => artifact.name === "quality-evidence");
    assert(
      candidates.length,
      artifactId ? "named artifact missing from Quality run" : "quality-evidence artifact missing",
    );
    const matches = candidates.filter((artifact) => {
      assert.equal(artifact.name, "quality-evidence", "named artifact is not quality-evidence");
      const created = Date.parse(artifact.created_at);
      assert(Number.isFinite(created), "invalid quality-evidence creation time");
      return start <= created && created <= end;
    });
    assert(matches.length, "quality-evidence artifact is not from the latest successful attempt");
    const available = matches.filter((artifact) => artifact.expired === false);
    assert(available.length, "quality-evidence artifact expired or expiry unknown");
    assert.equal(
      available.length,
      1,
      "ambiguous quality-evidence artifacts in latest successful attempt",
    );
    const [artifact] = available;
    assert(
      Number.isSafeInteger(artifact.id) && artifact.id > 0,
      "invalid quality-evidence artifact ID",
    );
    assert.equal(artifact.workflow_run?.head_sha, run.head_sha, "artifact candidate mismatch");
    return { run, artifact };
  };
  // Retiring a deployment releases no candidate: retire.yml admits only the environment, which the
  // world must declare behind one required reviewer.
  if (process.argv[2] === "--admit-retirement") {
    const target = process.argv[3];
    if (!target || process.argv[4] !== "--world" || !process.argv[5] || process.argv.length > 6) {
      console.error("usage: select-candidate.mjs --admit-retirement <name> --world <dir>");
      process.exit(2);
    }
    await admitEnvironment(await readWorld(process.argv[5]), target);
    await appendFile(environment.GITHUB_OUTPUT, `environment=${target}\n`);
    process.exit(0);
  }
  // The reusable workflow's admission job, run from Clockgrove's main branch (trusted tooling, not
  // the candidate's own): the candidate the caller supplies must be the qualified candidate of that
  // Quality run and artifact in Clockgrove's repository and the commit the world pins, and the
  // world must declare the environment behind one required reviewer of the calling repository.
  if (process.argv[2] === "--admit-environment") {
    let values;
    try {
      ({ values } = parseArgs({
        args: process.argv.slice(3),
        allowPositionals: true,
        options: {
          world: { type: "string" },
          "world-root": { type: "string" },
          candidate: { type: "string" },
          "quality-run": { type: "string" },
          artifact: { type: "string" },
        },
      }));
    } catch {
      values = {};
    }
    const target = process.argv[3];
    if (
      !target ||
      !values.world ||
      !values["world-root"] ||
      !values.candidate ||
      !values["quality-run"]
    ) {
      console.error(
        "usage: select-candidate.mjs --admit-environment <name> --world <dir> --world-root <checkout> --candidate <commit> --quality-run <id> [--artifact <id>]",
      );
      process.exit(2);
    }
    // A calling repository's own workflow token reaches only that repository, so Clockgrove's
    // Quality run and its evidence are read with the caller's CLOCKGROVE_EVIDENCE_TOKEN, a token
    // that can read Clockgrove's Actions runs and artifacts (Clockgrove passes its own token).
    const evidenceToken = environment.CLOCKGROVE_EVIDENCE_TOKEN?.trim();
    assert(
      evidenceToken,
      "deployment admission: missing CLOCKGROVE_EVIDENCE_TOKEN, a token that reads clockgrove/clockgrove's Actions runs and artifacts",
    );
    const { run, artifact } = await qualifiedRun(
      CLOCKGROVE_REPOSITORY,
      evidenceToken,
      values["quality-run"],
      values.artifact,
    );
    assert.equal(
      values.candidate,
      run.head_sha,
      "admission requires the exact qualified candidate",
    );
    // The world directory is checked before it is read: one spelling, inside the caller's checkout.
    const directory = await admittedWorldDirectory(values.world, values["world-root"]);
    await admitEnvironment(await readWorld(directory, { commit: run.head_sha }), target);
    await appendFile(
      environment.GITHUB_OUTPUT,
      `environment=${target}\nworld=${directory}\nartifact_id=${artifact.id}\n`,
    );
    process.exit(0);
  }
}

try {
  await main();
} catch (error) {
  maskedOutput().fail("deployment admission", error);
}
