// Hosted runner CLI and offline verification of the versioned distributed Qualification proof.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, cp, lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  coveragePlan,
  graphCommand,
  inventoryCommand,
  laneCommand,
  lanes,
} from "./distributed-long-run-plan.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const put = async (file, value) =>
  writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
function checkout(clean = true, source = root) {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: source,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    }).trim();
  if (clean) assert.equal(git("status", "--porcelain"), "", "clean candidate checkout required");
  return { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") };
}
function hosted(candidate) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(candidate.commit, process.env.GITHUB_SHA, "GitHub SHA differs from checkout");
  return {
    provider: "github-actions",
    repository: process.env.GITHUB_REPOSITORY,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
  };
}
async function fresh(output) {
  assert(
    path.isAbsolute(output) && !`${output}/`.startsWith(`${root}/`),
    "new output outside checkout required",
  );
  await mkdir(output);
}
const turboRuns = path.join(root, ".turbo/runs");
async function summaries() {
  return readdir(turboRuns).catch((e) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
}
async function runLane(id, directory, startedAt) {
  const { checkExecution, instant, hashesAt, laneFiles, windowMs, verifyLane } = await import(
    "./distributed-long-run-proof.mjs"
  );
  const { recordCommand, digest } = await import("./evidence.mjs");
  assert(lanes.includes(id), "unknown long-run lane");
  const output = path.resolve(directory);
  const candidate = checkout();
  const execution = hosted(candidate);
  checkExecution(execution, execution);
  assert(instant(startedAt) <= Date.now(), "kickoff is in the future");
  const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  assert.match(boot, /^[a-f0-9-]{36}$/u);
  const runner = {
    name: process.env.RUNNER_NAME,
    job: process.env.GITHUB_JOB,
    environment: process.env.RUNNER_ENVIRONMENT,
    bootDigest: digest(boot),
  };
  assert.equal(runner.job, "long-run");
  assert.equal(runner.environment, "github-hosted");
  assert(runner.name, "missing GitHub runner name");
  await fresh(output);
  await put(path.join(output, "lane.json"), {
    kind: "clockgrove.distributed-long-run-lane",
    version: 1,
    id,
    output,
    candidate,
    execution,
    runner,
    startedAt,
  });
  // Only the actual two journal files may write their combined original output.
  delete process.env.CLOCKGROVE_WAVE2_EVIDENCE;
  if (id === "journal") process.env.CLOCKGROVE_WAVE2_EVIDENCE = path.join(output, "wave2");
  async function run(name, command) {
    const remaining = instant(startedAt) + windowMs - Date.now();
    assert(remaining > 0, "distributed Qualification deadline expired");
    const status = await recordCommand(output, name, command, { timeoutMs: remaining });
    assert.equal(status, 0, `${id}/${name} failed; see the retained command receipt`);
  }
  let before;
  if (id === "portable") {
    await run("inventory", inventoryCommand(output));
    await run("graph", graphCommand);
    before = new Set(await summaries());
  }
  await run("command", laneCommand(id, output));
  if (id === "portable") {
    const created = (await summaries()).filter(
      (name) => name.endsWith(".json") && !before.has(name),
    );
    assert.equal(created.length, 1, "expected exactly one new Turbo run summary");
    await copyFile(path.join(turboRuns, created[0]), path.join(output, "turbo.json"));
  }
  assert.deepEqual(checkout(), candidate, "checkout changed during lane");
  const laneFile = path.join(output, "lane.json");
  const artifacts = await hashesAt(output, laneFiles(id));
  await writeFile(
    laneFile,
    `${JSON.stringify({ ...(await readJson(laneFile)), artifacts }, null, 2)}\n`,
  );
  await verifyLane({
    dir: output,
    id,
    candidate,
    execution,
    startedAt,
    plan: await coveragePlan(root),
  });
}
async function assemble(directory, startedAt, output) {
  const { checkExecution, exactSet, instant, verifyLane, summary } = await import(
    "./distributed-long-run-proof.mjs"
  );
  directory = path.resolve(directory);
  output = path.resolve(output);
  const candidate = checkout();
  const execution = hosted(candidate);
  checkExecution(execution, execution);
  assert(instant(startedAt) <= Date.now(), "kickoff is in the future");
  assert((await lstat(directory)).isDirectory(), "invalid transferred artifacts root");
  const entries = await readdir(directory, { withFileTypes: true });
  assert(
    entries.every((e) => e.isDirectory()),
    "expected independent transferred artifacts",
  );
  const prefix = `long-run-${execution.runId}-${execution.runAttempt}-`;
  exactSet(
    entries.map((e) => e.name),
    lanes.map((id) => prefix + id),
    "same-attempt artifact names",
  );
  const plan = await coveragePlan(root);
  const verified = await Promise.all(
    lanes.map((id) =>
      verifyLane({
        dir: path.join(directory, prefix + id),
        id,
        candidate,
        execution,
        startedAt,
        plan,
      }),
    ),
  );
  const result = summary(candidate, execution, startedAt, verified);
  assert(instant(result.completedAt) <= Date.now(), "unobserved future command");
  await fresh(output);
  await mkdir(path.join(output, "lanes"));
  for (const id of lanes)
    await cp(path.join(directory, prefix + id), path.join(output, "lanes", id), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  await copyFile(
    path.join(output, "lanes/journal/wave2/journal-long-runs.json"),
    path.join(output, "journal-long-runs.json"),
  );
  await put(path.join(output, "distributed-long-run.json"), result);
  await readDistributedLongRun(output, candidate, execution);
}

/** Independently reconstruct a retained proof on its candidate tree, including raw command logs. */
export async function readDistributedLongRun(
  directory,
  candidate,
  execution,
  { root: source = root } = {},
) {
  const { checkExecution, exactSet, filesAt, instant, laneFiles, verifyLane, summary } =
    await import("./distributed-long-run-proof.mjs");
  const { digest } = await import("./evidence.mjs");
  const expected = { commit: candidate.commit, tree: candidate.tree };
  assert.deepEqual(
    checkout(false, source),
    expected,
    "the coverage catalog must match the recorded checkout",
  );
  const tracked = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd: source,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  }).trim();
  assert.equal(tracked, "", "the coverage catalog has uncommitted modifications");
  const proof = await readJson(path.join(directory, "distributed-long-run.json"));
  assert.deepEqual(proof.candidate, expected);
  checkExecution(proof.execution, execution);
  const all = [
    "distributed-long-run.json",
    "journal-long-runs.json",
    "lanes/",
    ...lanes.flatMap((id) => [
      `lanes/${id}/`,
      ...laneFiles(id).map((name) => `lanes/${id}/${name}`),
    ]),
  ];
  exactSet(await filesAt(directory), all, "unexpected distributed artifact or directory");
  const plan = await coveragePlan(source);
  const observed = await Promise.all(
    lanes.map((id) =>
      verifyLane({
        dir: path.join(directory, "lanes", id),
        id,
        candidate: expected,
        execution: proof.execution,
        startedAt: proof.startedAt,
        plan,
      }),
    ),
  );
  const result = summary(expected, proof.execution, proof.startedAt, observed);
  assert(instant(result.completedAt) <= Date.now(), "unobserved future command");
  assert.equal(
    digest(await readFile(path.join(directory, "journal-long-runs.json"))),
    result.journalDigest,
    "published journal differs from raw lane",
  );
  assert.deepEqual(proof, result, "distributed summary exceeds its observations");
  return result;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "matrix" && !args.length) console.log(JSON.stringify(lanes));
  else if (command === "start" && !args.length) console.log(new Date().toISOString());
  else if (command === "lane" && args.length === 3) await runLane(...args);
  else if (command === "verify" && args.length === 3) await assemble(...args);
  else
    throw new Error(
      "expected matrix | start | lane <id> <dir> <kickoff> | verify <inputs> <kickoff> <new-dir>",
    );
}
