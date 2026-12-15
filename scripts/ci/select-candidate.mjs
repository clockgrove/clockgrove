import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { maskedOutput, shownValue } from "../check-secrets.mjs";
import {
  admittedWorldDirectory,
  readWorld,
  readWorldEnvironment,
  worldEnvironments,
} from "../world/repository.mjs";
import { assertCommitOnMain } from "./candidate-on-main.mjs";
import { missingRoutingMetadata } from "./routing-metadata.mjs";
import { CLOCKGROVE_REPOSITORY } from "./world-release.mjs";

// Every failure leaves through the one masked exit point: an assertion shows only its message's
// first line, never the values it compared (a caller-supplied candidate, say).
async function main() {
  // Runs only in the trusted release workflow, never in PR jobs.
  const environment = process.env;
  assert.equal(
    environment.REPOSITORY_DEPLOYMENT_ENABLED,
    "true",
    "deployment admission held: repository variable REPOSITORY_DEPLOYMENT_ENABLED is pending",
  );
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
  // `api(repository)(suffix)` reads `repos/<repository>/<suffix>` with the workflow's token.
  const api = (repository) => async (suffix) => {
    const response = await fetch(`${environment.GITHUB_API_URL}/repos/${repository}/${suffix}`, {
      headers: {
        authorization: `Bearer ${environment.GITHUB_TOKEN}`,
        accept: "application/vnd.github+json",
      },
    });
    assert(response.ok, "candidate selection: authenticated CI metadata unavailable");
    return response.json();
  };
  // A qualified candidate, read from Clockgrove's repository through the API: a successful dispatched
  // Quality run on main (a cut release candidate) whose commit is on main, its quality job passed, and
  // its one unexpired quality-evidence artifact. Returns the run and that artifact.
  const qualifiedRun = async (repository, runId) => {
    assert(/^\d+$/u.test(runId ?? ""), "missing qualified Quality run ID");
    const read = api(repository);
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
    const jobs = await read(`actions/runs/${runId}/jobs`);
    assert(
      jobs.jobs.some((job) => job.name === "quality" && job.conclusion === "success"),
      "required quality job did not pass",
    );
    const artifacts = await read(`actions/runs/${runId}/artifacts`);
    const matches = artifacts.artifacts.filter(
      (artifact) => artifact.name === "quality-evidence" && !artifact.expired,
    );
    assert.equal(matches.length, 1, "qualified candidate evidence artifact missing or ambiguous");
    assert.equal(matches[0].workflow_run.head_sha, run.head_sha, "artifact candidate mismatch");
    return { run, artifact: matches[0] };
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
      !values["quality-run"] ||
      !values.artifact
    ) {
      console.error(
        "usage: select-candidate.mjs --admit-environment <name> --world <dir> --world-root <checkout> --candidate <commit> --quality-run <id> --artifact <id>",
      );
      process.exit(2);
    }
    const { run, artifact } = await qualifiedRun(CLOCKGROVE_REPOSITORY, values["quality-run"]);
    assert.equal(
      values.candidate,
      run.head_sha,
      "admission requires the exact qualified candidate",
    );
    assert.equal(String(artifact.id), values.artifact, "admission requires the qualified artifact");
    // The world directory is checked before it is read: one spelling, inside the caller's checkout.
    const directory = await admittedWorldDirectory(values.world, values["world-root"]);
    await admitEnvironment(await readWorld(directory, { commit: run.head_sha }), target);
    await appendFile(environment.GITHUB_OUTPUT, `environment=${target}\nworld=${directory}\n`);
    process.exit(0);
  }
  const event = JSON.parse(await readFile(environment.GITHUB_EVENT_PATH, "utf8"));
  const automatic = environment.GITHUB_EVENT_NAME === "workflow_run";
  // A cut release candidate deploys to development only once the fixture world's development
  // environment carries its own routing metadata. Until then the run names no environment, so no
  // development deploy is queued.
  const fixture = await readWorld(fileURLToPath(new URL("../../worlds/fixture", import.meta.url)));
  if (automatic) {
    const { config: development } = await readWorldEnvironment(fixture, "development", {
      validate: false,
    });
    if (missingRoutingMetadata(development).length) {
      console.log("development is not configured; no deployment selected");
      process.exit(0);
    }
  }
  const runId = automatic ? String(event.workflow_run.id) : event.inputs.quality_run_id;
  const { run, artifact } = await qualifiedRun(environment.GITHUB_REPOSITORY, runId);
  if (!automatic)
    assert.equal(
      event.inputs.candidate,
      run.head_sha,
      "protected staging approval requires exact candidate",
    );
  const target = automatic ? "development" : "staging";
  await admitEnvironment(fixture, target);
  await appendFile(
    environment.GITHUB_OUTPUT,
    `candidate=${run.head_sha}\nrun_id=${runId}\nartifact_id=${artifact.id}\nartifact_digest=${artifact.digest}\nenvironment=${target}\n`,
  );
}

try {
  await main();
} catch (error) {
  maskedOutput().fail("deployment admission", error);
}
