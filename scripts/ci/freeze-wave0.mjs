import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoSecretValues } from "../check-secrets.mjs";
import { canonicalCommands, sameCommand } from "./canonical-commands.mjs";
import { digest, validateEvidence } from "./evidence.mjs";

const repository = "clockgrove/clockgrove";
const checklist = JSON.parse(
  await readFile(new URL("./wave0-exit-checklist.json", import.meta.url), "utf8"),
).items;
const stagingProof = "Prove the deployed environment (read-only plan and cloud suite)";

export function wave0Dispositions(manifest, stagingUrl, acceptance) {
  const { candidate, commands, artifacts } = manifest;
  assert.equal(acceptance?.commit, candidate.commit, "maintainer acceptance candidate mismatch");
  assert(
    typeof acceptance.review === "string" &&
      acceptance.review.trim() &&
      typeof acceptance.reason === "string" &&
      acceptance.reason.trim(),
    "maintainer acceptance requires a review reference and reason",
  );
  return checklist.map(({ item, owner, exit }) => {
    const evidence = [];
    for (const name of exit.commands ?? []) {
      const command = canonicalCommands.find(([label]) => name === label)?.[1];
      const passed = commands.find(
        (receipt) => receipt.status === "passed" && sameCommand(receipt.command, command),
      );
      assert(
        passed &&
          artifacts.some(
            ({ path, digest }) => path === `${name}.log` && digest === passed.outputDigest,
          ),
        `${item} Missing passing evidence for ${name}`,
      );
      evidence.push({ command, digest: passed.outputDigest });
    }
    if (exit.recovery) {
      const observed = manifest.wave0Checklist.find((entry) => entry.item === item);
      const summary = manifest[exit.recovery];
      assert.equal(summary.status, "passed", `${item} Missing ${exit.recovery} proof`);
      const proof =
        observed?.disposition === "passed"
          ? observed
          : manifest.wave0Checklist.find(
              (entry) =>
                entry.disposition === "passed" && summary.evidence.includes(entry.artifact),
            );
      assert(proof, `${item} Missing retained ${exit.recovery} evidence`);
      evidence.push({ command: proof.command, artifact: proof.artifact, digest: proof.digest });
    }
    if (exit.staging) {
      assert(stagingUrl, `${item} Missing staging proof`);
      evidence.push({
        run: stagingUrl,
        commands: [
          ["pnpm", "infra:plan", "staging"],
          ["pnpm", "test:cloud", "staging"],
        ],
      });
    }
    if (exit.maintainer) evidence.push({ review: acceptance.review });
    const reason = exit.maintainer ? acceptance.reason : exit.accepted;
    assert(evidence.length || reason, `${item} Missing exit disposition`);
    return {
      item,
      owner,
      disposition: reason ? "accepted" : "passed",
      evidence,
      ...(reason ? { reason } : {}),
    };
  });
}

export function wave0StagingUrl(run, jobs, artifacts, candidate) {
  assert.equal(run.path, ".github/workflows/release.yml", "expected a Guarded release run");
  assert.equal(run.event, "workflow_dispatch", "staging release requires a manual dispatch");
  assert.equal(run.head_repository.full_name, repository, "staging release repository mismatch");
  const job = jobs.jobs.find(({ name }) => name === "staging / deploy");
  assert(
    job?.conclusion === "success" &&
      job.steps.some(({ name, conclusion }) => name === stagingProof && conclusion === "success"),
    "staging deployment and cloud suite must both pass",
  );
  assert(
    artifacts.artifacts.some(({ name }) => name === `deployment-staging-${candidate.commit}`),
    "staging run did not retain this candidate's deployment evidence",
  );
  return `https://github.com/${repository}/actions/runs/${run.id}`;
}

async function github(suffix) {
  const response = await fetch(`https://api.github.com/repos/${repository}/${suffix}`, {
    headers: { accept: "application/vnd.github+json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  assert(response.ok, `GitHub evidence lookup failed (HTTP ${response.status})`);
  return response.json();
}

async function freeze([qualificationFile, deploymentFile, stagingRun, acceptanceFile, output]) {
  assert(
    qualificationFile &&
      deploymentFile &&
      /^\d+$/u.test(stagingRun ?? "") &&
      acceptanceFile &&
      output,
    "usage: freeze-wave0 <qualification manifest> <deployment manifest> <staging run ID> <maintainer acceptance JSON> <out dir>",
  );
  const [qualification, deployment, acceptance] = await Promise.all(
    [qualificationFile, deploymentFile, acceptanceFile].map(async (file) =>
      JSON.parse(await readFile(file, "utf8")),
    ),
  );
  await validateEvidence(qualification, path.dirname(qualificationFile));
  await validateEvidence(deployment, path.dirname(deploymentFile));
  const { candidate, execution } = qualification;
  assert(candidate.clean && candidate.buildDigest, "a clean qualified build is required");
  assert.deepEqual(deployment.candidate, candidate, "staging and qualification candidate mismatch");
  assert(
    deployment.deployments.some(
      ({ environment, status }) => environment === "staging" && status === "passed",
    ),
    "staging deployment receipt must pass",
  );
  assert(
    execution.provider === "github-actions" && /^\d+$/u.test(execution.runId ?? ""),
    "qualification must come from GitHub Actions",
  );
  const runPath = `actions/runs/${stagingRun}`;
  const [qualified, qualifiedJobs, staged, stagedJobs, stagedArtifacts] = await Promise.all([
    github(`actions/runs/${execution.runId}`),
    github(`actions/runs/${execution.runId}/attempts/${execution.runAttempt}/jobs`),
    github(runPath),
    github(`${runPath}/jobs`),
    github(`${runPath}/artifacts`),
  ]);
  assert(
    qualified.path === ".github/workflows/qualification.yml" &&
      qualified.head_repository.full_name === repository &&
      qualified.head_branch === "main" &&
      qualified.head_sha === candidate.commit &&
      qualifiedJobs.jobs.some(
        ({ name, conclusion }) => name === "qualification" && conclusion === "success",
      ),
    "expected a passing main Qualification job for this candidate",
  );
  const stagingUrl = wave0StagingUrl(staged, stagedJobs, stagedArtifacts, candidate);
  const { file, checksum } = await writeWave0Manifest(output, {
    wave: 0,
    candidate,
    qualification: { run: qualified.html_url, attempt: execution.runAttempt },
    staging: { run: stagingUrl, deployments: deployment.deployments },
    exitChecklist: wave0Dispositions(qualification, stagingUrl, acceptance),
  });
  console.log(`Wave 0 manifest: ${file} (${checksum})`);
}

/**
 * Writes `wave0-manifest.json` and its `sha256sum --check` sidecar into `output`, refusing to
 * overwrite either. Returns the manifest path and its `sha256:` digest.
 */
export async function writeWave0Manifest(output, manifest) {
  const bytes = `${JSON.stringify(manifest, null, 2)}\n`;
  assertNoSecretValues(bytes, "frozen Wave 0 manifest");
  const name = "wave0-manifest.json";
  const checksum = digest(bytes);
  const file = path.join(output, name);
  await mkdir(output, { recursive: true });
  await writeFile(file, bytes, { flag: "wx" });
  await writeFile(path.join(output, `${name}.sha256`), `${checksum.slice(7)}  ${name}\n`, {
    flag: "wx",
  });
  return { file, checksum };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await freeze(process.argv.slice(2));
