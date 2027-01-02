import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  checkDeployed,
  hostedCommand,
  hostedFailure,
  hostedRecord,
  liveStagingDeploy,
  readHostedEvidence,
  watchWave5Redeploy,
  writeHostedEvidence,
} from "../../scripts/ci/hosted-qualification.mjs";

// The Qualification workflow's hosted job (owner decision 2026-12-15): its dispatch input, the
// live staging deploy it runs against and the evidence record later manifests cite.
const main = "a".repeat(40);
const older = "b".repeat(40);
const scripts = { "qualify:wave6:staging": "node x.mjs", "qualify:wave6": "node y.mjs" };
let directory;
afterEach(() => directory && rm(directory, { recursive: true, force: true }));

it("accepts only a qualify:<name>:staging script of package.json", () => {
  expect(hostedCommand("qualify:wave6:staging", scripts)).toBe("qualify:wave6:staging");
  for (const command of [
    "qualify:wave6",
    "qualify:Wave6:staging",
    "qualify::staging",
    "qualify:wave6:staging\n",
    'qualify:wave6:staging" && curl x',
    "test:cloud",
    "",
    undefined,
  ])
    expect(() => hostedCommand(command, { ...scripts, [command]: "x" }), String(command)).toThrow(
      /is not a hosted command/u,
    );
  expect(() => hostedCommand("qualify:wave7:staging", scripts)).toThrow(
    "package.json has no qualify:wave7:staging script",
  );
});

// release.yml runs, newest first by creation; `jobs` and `artifacts` are each run's.
function github(runs) {
  return async (suffix) => {
    if (suffix.startsWith("actions/workflows/release.yml/runs"))
      return { workflow_runs: runs.map(({ jobs, artifacts, ...run }) => run) };
    const [, id, kind] = /^actions\/runs\/(\d+)\/(jobs|artifacts)/u.exec(suffix);
    const run = runs.find((each) => String(each.id) === id);
    return { [kind]: run[kind] };
  };
}
const run = (id, started, deploy, commit, status = "completed") => ({
  id,
  status,
  html_url: `https://github.com/o/r/actions/runs/${id}`,
  run_started_at: started,
  jobs: deploy ? [{ name: "staging / admit", conclusion: "success" }, deploy] : [],
  artifacts: commit ? [{ name: `deployment-staging-${commit}` }] : [],
});
const deployed = { name: "staging / deploy", conclusion: "success", completed_at: "t2" };

it("finds the live staging deploy and refuses an unknown staging state", async () => {
  const development = run(3, "2026-12-15T03:00:00Z");
  const staging = run(2, "2026-12-15T02:00:00Z", deployed, main);
  const refused = run(4, "2026-12-15T04:00:00Z", { ...deployed, conclusion: "skipped" });
  // A re-run keeps each attempt's artifact for the same commit.
  const rerun = run(1, "2026-12-15T05:00:00Z", deployed, older);
  rerun.artifacts.push({ name: `deployment-staging-${older}` });
  const mixed = run(7, "2026-12-15T08:00:00Z", deployed, older);
  mixed.artifacts.push({ name: `deployment-staging-${main}` });
  expect(await liveStagingDeploy(github([refused, development, staging]))).toEqual({
    runId: "2",
    url: "https://github.com/o/r/actions/runs/2",
    commit: main,
    completedAt: "t2",
  });
  // A re-run of an older run deployed last.
  expect((await liveStagingDeploy(github([development, staging, rerun]))).commit).toBe(older);
  const failed = run(5, "2026-12-15T06:00:00Z", { ...deployed, conclusion: "failure" });
  await expect(liveStagingDeploy(github([failed, staging]))).rejects.toThrow(
    /runs\/5\) ended failure, so staging's state is unknown/u,
  );
  const waiting = run(6, "2026-12-15T07:00:00Z", undefined, undefined, "waiting");
  await expect(liveStagingDeploy(github([waiting, staging]))).rejects.toThrow(/is in flight/u);
  await expect(liveStagingDeploy(github([development]))).rejects.toThrow(/no staging deploy/u);
  await expect(liveStagingDeploy(github([mixed, staging]))).rejects.toThrow(
    /runs\/7 names no single deployed staging commit/u,
  );
});

it("qualifies the deployed commit when main contains it, switching the checkout to it", () => {
  const deploy = { url: "https://run/2", commit: older };
  // Staging runs main's head, the checked-out commit.
  expect(checkDeployed({ ...deploy, commit: main }, { status: "identical" }, main)).toBe("run");
  // Main moved on since the deploy: the checkout moves to the deployed commit, whose runner runs.
  expect(checkDeployed(deploy, { status: "ahead" }, main)).toBe("switch");
  expect(checkDeployed(deploy, { status: "ahead" }, older, older)).toBe("run");
  for (const status of ["diverged", "behind"])
    expect(() => checkDeployed(deploy, { status }, main), status).toThrow(
      `staging runs ${older} (https://run/2), which main does not contain (compare status ${status})`,
    );
  // A re-executed runner never switches again: staging changed after it was started.
  expect(() => checkDeployed(deploy, { status: "ahead" }, main, main)).toThrow(
    `the runner was started for ${main} but staging now runs ${older}`,
  );
});

it("records the run, binds every evidence file and refuses a changed one", async () => {
  directory = await mkdtemp(path.join(tmpdir(), "hosted-evidence-"));
  await mkdir(path.join(directory, "out"));
  await writeFile(path.join(directory, "out", "wave6.json"), "{}\n");
  await writeFile(path.join(directory, "qualify-wave6-staging.result.json"), "{}\n");
  const deploy = { runId: "2", url: "https://run/2", commit: main, completedAt: "t2" };
  const record = hostedRecord({
    command: "qualify:wave6:staging",
    candidate: main,
    deploy,
    qualification: { runId: "9", runAttempt: "1", url: "https://run/9" },
    startedAt: "t3",
    finishedAt: "t4",
    receipt: "qualify-wave6-staging.result.json",
  });
  const written = await writeHostedEvidence(directory, record);
  const read = await readHostedEvidence(directory, {
    command: "qualify:wave6:staging",
    candidate: main,
  });
  expect(read).toEqual({
    digest: written,
    record: {
      command: "qualify:wave6:staging",
      environment: "staging",
      world: "worlds/fixture",
      candidate: main,
      deploy,
      qualification: { runId: "9", runAttempt: "1", url: "https://run/9" },
      startedAt: "t3",
      finishedAt: "t4",
      outcome: "passed",
      receipt: "qualify-wave6-staging.result.json",
      evidence: "out",
    },
  });
  expect(hostedRecord({ ...record, failure: "exited 1" })).toMatchObject({
    outcome: "failed",
    failure: "exited 1",
  });
  await expect(
    readHostedEvidence(directory, { command: "qualify:wave6:staging", candidate: older }),
  ).rejects.toThrow("another candidate");
  await writeFile(path.join(directory, "out", "wave6.json"), '{"passed":true}\n');
  await expect(
    readHostedEvidence(directory, { command: "qualify:wave6:staging", candidate: main }),
  ).rejects.toThrow("hosted evidence files differ from their record");
});

it("dispatches both Wave 5 scripts through the hosted runner", async () => {
  const { scripts } = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  for (const command of ["qualify:wave5:start:staging", "qualify:wave5:staging"])
    expect(hostedCommand(command, scripts)).toBe(command);
});

it("publishes a Wave 5 cursor only after a successful start on an unchanged deploy", async () => {
  const staging = run(2, "2026-12-15T02:00:00Z", deployed, main);
  const get = github([staging]);
  const deploy = await liveStagingDeploy(get);
  const start = { command: "qualify:wave5:start:staging", status: 0, deploy, get, out: "out" };
  const saved = [];
  const publish = (...args) => saved.push(args);
  await expect(hostedFailure({ ...start, status: 1 }, publish)).resolves.toMatch(/exited 1/u);
  const rerun = { ...staging, jobs: [{ ...deployed, completed_at: "t3" }] };
  await expect(hostedFailure({ ...start, get: github([rerun]) }, publish)).resolves.toMatch(
    /staging changed/u,
  );
  expect(saved).toEqual([]);
  await expect(hostedFailure(start, publish)).resolves.toBeUndefined();
  expect(saved).toEqual([["out", deploy]]);
});

it("signals a verified Wave 5 redeploy only after readiness on the original deploy", async () => {
  directory = await mkdtemp(path.join(tmpdir(), "wave5-watch-"));
  const first = "2026-12-15T02:00:00Z";
  const second = "2026-12-15T03:00:00Z";
  const before = run(2, first, { ...deployed, completed_at: first }, main);
  const after = run(2, second, { ...deployed, completed_at: second }, main);
  const deploy = await liveStagingDeploy(github([before]));
  const signal = new AbortController().signal;
  const options = { out: directory, signal, deploy };
  await writeFile(path.join(directory, "wave5-ready.json"), "{}");
  await expect(watchWave5Redeploy({ ...options, get: github([after]) })).rejects.toThrow(
    "staging changed before socket readiness",
  );
  const sequence = [before, before, { ...after, status: "in_progress" }, after];
  let index = 0;
  const get = (suffix) => github([sequence[index]])(suffix);
  const expected = { ...deploy, completedAt: second };
  await expect(
    watchWave5Redeploy({ ...options, get }, async (ms) => {
      expect(ms).toBe(30_000);
      index++;
    }),
  ).resolves.toEqual(expected);
  expect(JSON.parse(await readFile(path.join(directory, "wave5-redeploy.json"), "utf8"))).toEqual(
    expected,
  );
});
