// Runs one hosted qualification command against the live staging deploy of worlds/fixture: the
// Qualification workflow's dispatch-only `hosted` job (owner decision 2026-12-15; issues 730, 737,
// 951, 731 and 1344).
//
//   node scripts/ci/hosted-qualification.mjs check <command>
//   node scripts/ci/hosted-qualification.mjs run <command> <new directory>
//
// `check` accepts only a `qualify:<name>:staging` script of the root package.json. It needs no
// installed dependency, so the job runs it before anything else. `run` checks the command again and
// qualifies the commit staging runs: the last successful staging deploy (a release.yml run's
// `staging / deploy` job). It refuses unless main contains that commit. The job checks out main's
// head at dispatch, which is usually newer than the deploy, so when HEAD differs `run` fetches the
// deployed commit from the public repository without credentials, checks it out in place with its
// Git LFS objects, installs its locked dependencies and re-executes that commit's own runner, which
// checks the command against that commit's package.json. The candidate runner runs
// `pnpm run <command> --out <directory>/out` through recordCommand, with the job's environment and
// CLOCKGROVE_CLOUD_ENVIRONMENT and CLOCKGROVE_CLOUD_WORLD set as `pnpm test:cloud` sets them, and
// CLOCKGROVE_STAGING_DEPLOY_COMPLETED_AT set to the live deploy job’s completion time. It runs
// without GITHUB_TOKEN. Then it writes <directory>/hosted-evidence.json (hostedRecord) and exits
// non-zero unless the command passed and staging still runs the same deploy. Wave 5 start
// instead holds its socket across an operator redeploy of the same commit. The runner checks
// the original deploy at readiness and the new one again after the command completes.
//
// The contract a hosted command follows: it writes its evidence only under the `--out` directory,
// secret-free, and exits 0 only when every item it proves passed. A wave's manifest builder
// (`qualify:waveN`) takes the run's downloaded hosted-evidence artifact, reads it with
// readHostedEvidence and cites it as { command, run: qualification.runId, digest }.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const HOSTED_COMMAND = /^qualify:[a-z0-9-]+(?::[a-z0-9-]+)*:staging$/u;
export const RECORD = "hosted-evidence.json";
const WORLD = "worlds/fixture";
// Below the job's 120 minutes, so the record is still written and uploaded after a timeout.
const COMMAND_MINUTES = 110;
const STAGING_DEPLOY_JOB = "staging / deploy";
// Set on the runner re-executed from the deployed commit, to the commit it was started for.
const SWITCHED = "CLOCKGROVE_HOSTED_SWITCHED";
const SCRIPT = "scripts/ci/hosted-qualification.mjs";
const digest = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** `command` when it is a `qualify:<name>:staging` script of `scripts`; throws otherwise. */
export function hostedCommand(command, scripts) {
  if (typeof command !== "string" || !HOSTED_COMMAND.test(command))
    throw new Error(`${JSON.stringify(command)} is not a hosted command (qualify:<name>:staging)`);
  if (!Object.hasOwn(scripts ?? {}, command))
    throw new Error(`package.json has no ${command} script`);
  return command;
}

/** A reader of `repos/<repository>/<suffix>` from the GitHub REST API. */
export function gitHubReader({ api, repository, token }, request = fetch) {
  return async (suffix) => {
    const response = await request(`${api}/repos/${repository}/${suffix}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(30_000),
    });
    assert(response.ok, `GitHub ${suffix.split("?")[0]} unavailable (HTTP ${response.status})`);
    return response.json();
  };
}

class ReleaseInFlight extends Error {}

/**
 * The live staging deploy: the most recently started release.yml run whose `staging / deploy` job
 * ran, as { runId, url, commit, completedAt }. Refuses while any release run is in flight, and
 * when that job did not succeed, since staging's state is then unknown.
 */
export async function liveStagingDeploy(get) {
  const { workflow_runs: runs } = await get("actions/workflows/release.yml/runs?per_page=100");
  const live = runs.filter(({ status }) => status !== "completed");
  if (live.length > 0)
    throw new ReleaseInFlight(
      `release run ${live.map(({ html_url }) => html_url).join(", ")} is in flight; dispatch again once it has finished`,
    );
  // A re-run restarts an older run, so order by the latest attempt's start.
  for (const run of runs.toSorted((a, b) => b.run_started_at.localeCompare(a.run_started_at))) {
    const { jobs } = await get(`actions/runs/${run.id}/jobs?per_page=100`);
    const job = jobs.find(({ name }) => name === STAGING_DEPLOY_JOB);
    if (!job || job.conclusion === "skipped") continue;
    if (job.conclusion !== "success")
      throw new Error(
        `the latest staging deploy (${run.html_url}) ended ${job.conclusion}, so staging's state is unknown; deploy main's head to staging with release.yml, then dispatch again`,
      );
    const { artifacts } = await get(`actions/runs/${run.id}/artifacts?per_page=100`);
    // A re-run's failed attempt and its successful one each upload the same commit's artifact.
    const commits = [
      ...new Set(
        artifacts.flatMap(
          ({ name }) => /^deployment-staging-([0-9a-f]{40})$/u.exec(name)?.slice(1) ?? [],
        ),
      ),
    ];
    assert.equal(commits.length, 1, `${run.html_url} names no single deployed staging commit`);
    return {
      runId: String(run.id),
      url: run.html_url,
      commit: commits[0],
      completedAt: job.completed_at,
    };
  }
  throw new Error(
    "no staging deploy among the last 100 release runs; deploy main's head to staging with release.yml first",
  );
}

/**
 * Refuses unless main contains the commit staging runs, given `comparison`, the GitHub compare of
 * that commit with main. Returns "run" when `head` is that commit, the candidate, and "switch" when
 * the checkout must move to it first; `switched` is the commit a re-executed runner was started for.
 */
export function checkDeployed(deploy, comparison, head, switched) {
  if (comparison.status !== "identical" && comparison.status !== "ahead")
    throw new Error(
      `staging runs ${deploy.commit} (${deploy.url}), which main does not contain (compare status ${comparison.status}); deploy main's head to staging with release.yml, then dispatch again`,
    );
  if (head === deploy.commit) return "run";
  if (switched)
    throw new Error(
      `the runner was started for ${switched} but staging now runs ${deploy.commit} (${deploy.url}); dispatch again`,
    );
  return "switch";
}

/**
 * Moves the checkout in place to `commit`, fetched from `url` without credentials, with its Git LFS
 * objects and locked dependencies, then runs that commit's own runner with `args` and returns its
 * exit code. The runner keeps GITHUB_TOKEN for its API reads; the git and pnpm commands get none.
 */
function switchTo(commit, url, args) {
  const { GITHUB_TOKEN: _token, ...env } = process.env;
  const quiet = { ...env, GIT_TERMINAL_PROMPT: "0" };
  const run = (command, list, extra = {}) =>
    execFileSync(command, list, { cwd: root, stdio: "inherit", env: { ...quiet, ...extra } });
  run("git", ["-c", "credential.helper=", "fetch", "--no-tags", "--depth=1", url, commit]);
  run("git", ["-c", "advice.detachedHead=false", "checkout", "--detach", commit], {
    GIT_LFS_SKIP_SMUDGE: "1",
  });
  run("git", ["-c", "credential.helper=", "lfs", "pull"]);
  run("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"]);
  assert(existsSync(path.join(root, SCRIPT)), `${commit} has no ${SCRIPT}; deploy a newer commit`);
  const child = spawnSync(process.execPath, [path.join(root, SCRIPT), ...args], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, [SWITCHED]: commit },
  });
  return child.status ?? 1;
}

/** The hosted-evidence record: what ran, on which candidate, against which deploy, and its result. */
export function hostedRecord({
  command,
  candidate,
  deploy,
  qualification,
  startedAt,
  finishedAt,
  failure,
  receipt,
}) {
  return {
    command,
    environment: "staging",
    world: WORLD,
    candidate,
    deploy,
    qualification,
    startedAt,
    finishedAt,
    outcome: failure ? "failed" : "passed",
    ...(failure ? { failure } : {}),
    receipt,
    evidence: "out",
  };
}

/** Writes `record` to <directory>/hosted-evidence.json with the digest of every file beside it. */
export async function writeHostedEvidence(directory, record) {
  const { fileInventory } = await import("./evidence.mjs");
  const bytes = `${JSON.stringify({ ...record, files: await fileInventory(directory) }, null, 2)}\n`;
  await writeFile(path.join(directory, RECORD), bytes, { flag: "wx" });
  return digest(bytes);
}

/**
 * A downloaded hosted-evidence artifact, checked: its record names `command` and `candidate`, and
 * every file it lists has its digest and no other file is present. Returns { record, digest }.
 */
export async function readHostedEvidence(directory, { command, candidate }) {
  const { fileInventory } = await import("./evidence.mjs");
  const bytes = await readFile(path.join(directory, RECORD));
  const { files, ...record } = JSON.parse(bytes.toString("utf8"));
  assert.equal(record.command, command, "hosted evidence is for another command");
  assert.equal(record.candidate, candidate, "hosted evidence is for another candidate");
  assert.equal(record.deploy?.commit, candidate, "hosted evidence ran against another deploy");
  const present = (await fileInventory(directory)).filter(({ path: file }) => file !== RECORD);
  assert.deepEqual(present, files, "hosted evidence files differ from their record");
  return { record, digest: digest(bytes) };
}

async function publishStart(out, deploy) {
  const { publishWave5Start } = await import("./qualify-wave5-staging.mjs");
  await publishWave5Start(out, deploy);
}

export async function hostedFailure({ command, status, deploy, get, out }, publish = publishStart) {
  if (status !== 0) return `${command} exited ${status}`;
  const after = await liveStagingDeploy(get).catch((error) => ({ url: error.message }));
  if (
    after.runId !== deploy.runId ||
    after.completedAt !== deploy.completedAt ||
    after.commit !== deploy.commit
  )
    return `staging changed during the run: ${after.url}`;
  if (command === "qualify:wave5:start:staging") {
    try {
      await publish(out, deploy);
    } catch {
      // Database errors can contain connection credentials.
      return "could not publish the verified Wave 5 start";
    }
  }
  return undefined;
}

const redeployFile = (out) => path.join(out, "wave5-redeploy.json");

// The command's deadline bounds this watch. Only the runner can read the release API.
export async function watchWave5Redeploy({ get, deploy, out, signal }, wait = delay) {
  const current = () =>
    liveStagingDeploy((suffix) => {
      signal.throwIfAborted();
      return get(suffix);
    });
  while (!existsSync(path.join(out, "wave5-ready.json"))) await wait(1000, undefined, { signal });
  assert.deepEqual(await current(), deploy, "staging changed before socket readiness");
  signal.throwIfAborted();
  console.log("Wave 5 ready for redeploy");
  for (;;) {
    // Limit API usage while the operator dispatches and approves the release.
    await wait(30_000, undefined, { signal });
    let next;
    try {
      next = await current();
    } catch (error) {
      if (error instanceof ReleaseInFlight) continue;
      throw error;
    }
    assert.equal(next.commit, deploy.commit, "redeployed a different candidate");
    if (next.runId === deploy.runId && next.completedAt === deploy.completedAt) continue;
    assert(
      Date.parse(next.completedAt) > Date.parse(deploy.completedAt),
      "expected a newer deploy",
    );
    signal.throwIfAborted();
    const file = redeployFile(out);
    await writeFile(`${file}.tmp`, JSON.stringify(next), { flag: "wx" });
    await rename(`${file}.tmp`, file);
    return next;
  }
}

async function main([mode, command, directory]) {
  const usage = "usage: hosted-qualification.mjs check <command> | run <command> <new directory>";
  const { scripts } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  hostedCommand(command, scripts);
  if (mode === "check") return console.log(`${command} is a hosted command`);
  assert(mode === "run" && directory, usage);
  const env = process.env;
  const repository = env.GITHUB_REPOSITORY;
  assert(repository && env.GITHUB_TOKEN, "GITHUB_REPOSITORY and GITHUB_TOKEN are required");
  const get = gitHubReader({
    api: env.GITHUB_API_URL || "https://api.github.com",
    repository,
    token: env.GITHUB_TOKEN,
  });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const deploy = await liveStagingDeploy(get);
  const comparison = await get(`compare/${deploy.commit}...main?per_page=1`);
  if (checkDeployed(deploy, comparison, head, env[SWITCHED]) === "switch") {
    console.log(`staging runs ${deploy.commit} (${deploy.url}); switching to it from ${head}`);
    const url = `${env.GITHUB_SERVER_URL || "https://github.com"}/${repository}.git`;
    process.exitCode = switchTo(deploy.commit, url, ["run", command, path.resolve(directory)]);
    return;
  }
  // The command gets the staging credentials but not the job's GitHub token.
  delete env.GITHUB_TOKEN;
  const candidate = deploy.commit;
  console.log(`${command} on ${candidate} against the staging deploy ${deploy.url}`);

  const { recordCommand } = await import("./evidence.mjs");
  const name = command.replaceAll(":", "-");
  const out = path.join(directory, "out");
  await mkdir(out, { recursive: true });
  env.CLOCKGROVE_CLOUD_ENVIRONMENT = "staging";
  env.CLOCKGROVE_CLOUD_WORLD = path.join(root, WORLD);
  env.CLOCKGROVE_STAGING_DEPLOY = JSON.stringify(deploy);
  env.CLOCKGROVE_STAGING_DEPLOY_COMPLETED_AT = deploy.completedAt;
  const startedAt = new Date().toISOString();
  const controller = new AbortController();
  const watch =
    command === "qualify:wave5:start:staging"
      ? watchWave5Redeploy({ deploy, get, out, signal: controller.signal }).catch(async () => {
          if (!controller.signal.aborted) {
            console.error("Could not verify the Wave 5 redeploy");
            await writeFile(path.join(out, "wave5-aborted.json"), "{}").catch(() => {});
          }
          return null;
        })
      : deploy;
  const status = await recordCommand(directory, name, ["pnpm", "run", command, "--out", out], {
    timeoutMs: COMMAND_MINUTES * 60_000,
  }).finally(() => controller.abort());
  const finishedAt = new Date().toISOString();
  const expected = await watch;
  const failure = expected
    ? await hostedFailure({ command, status, deploy: expected, get, out }, async () => {
        assert.deepEqual(JSON.parse(await readFile(redeployFile(out), "utf8")), expected);
        await publishStart(out, deploy);
      })
    : "Wave 5 start ended without a verified redeploy";
  const record = hostedRecord({
    command,
    candidate,
    deploy,
    qualification: {
      runId: env.GITHUB_RUN_ID,
      runAttempt: env.GITHUB_RUN_ATTEMPT,
      url: `${env.GITHUB_SERVER_URL}/${repository}/actions/runs/${env.GITHUB_RUN_ID}`,
    },
    startedAt,
    finishedAt,
    failure,
    receipt: `${name}.result.json`,
  });
  const recorded = await writeHostedEvidence(directory, record);
  const line = `Hosted \`${command}\` ${record.outcome} on ${candidate} against ${deploy.url} (${RECORD} ${recorded}). A hosted run is never a Qualification pass.`;
  console.log(failure ? `${line}\n${failure}` : line);
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  process.exitCode = failure ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2)).catch((error) => {
    console.error(`hosted-qualification: ${error.message}`);
    process.exitCode = 1;
  });
