#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Ajv from "ajv";
import { ownedSubprocess } from "../lib/subprocess.mjs";
import { readHostedEvidence } from "./hosted-qualification.mjs";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const hash = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

export function caseStatus(reports, proof) {
  const matches = reports.flatMap(({ file: receipt, report }) =>
    (
      report.testResults ??
      (report.file && Array.isArray(report.cases)
        ? [{ name: report.file, assertionResults: report.cases }]
        : [])
    ).flatMap((suite) =>
      (suite.assertionResults ?? [])
        .filter(
          (test) =>
            suite.name.replaceAll("\\", "/").endsWith(proof.file) &&
            test.fullName === proof.name &&
            test.status !== "pending" &&
            test.status !== "skipped",
        )
        .map((test) => ({ receipt, status: test.status, name: test.fullName })),
    ),
  );
  return {
    ...proof,
    status:
      matches.length > 0 && matches.every((row) => row.status === "passed") ? "passed" : "failed",
    receipts: matches,
  };
}

export function checklistStatus(row, cases, commands, provenance) {
  const proofsPassed =
    row.cases.length > 0 &&
    row.cases.every((id) => cases.find((entry) => entry.id === id)?.status === "passed");
  const qualificationsPassed =
    row.id !== "exit-15" ||
    (provenance.status === "passed" &&
      commands.length > 0 &&
      commands.every((command) => command.status === 0 && !command.timedOut && !command.error));
  return proofsPassed && qualificationsPassed ? "passed" : "pending";
}

export function nativeProvenance(reports, rows) {
  const samples = reports
    .filter(({ report }) => report.completed === true && report.genesis)
    .filter(
      ({ report }) =>
        caseStatus(reports, { file: report.file, name: report.name }).status === "passed",
    )
    .map(({ file, report }) => ({ receipt: file, ...report }));
  const evals = reports
    .filter(({ report }) => report.rubric)
    .filter(
      ({ report }) =>
        caseStatus(reports, { file: report.file, name: report.name }).status === "passed",
    )
    .map(({ file, report }) => ({ receipt: file, ...report }));
  const attacks = rows.filter(
    (row) => row.kind === "failure" && /attack|credential|captured-result/u.test(row.id),
  );
  const complete =
    samples.some(
      (sample) =>
        sample.forks.some(
          ({ hash, manifest }) =>
            /^[a-f0-9]{64}$/u.test(hash) &&
            manifest.baseSnapshots?.some((base) => /^[a-f0-9]{64}$/u.test(base.stateHash)) &&
            manifest.randomState?.length > 0 &&
            manifest.policyVersions &&
            manifest.policyVersions.compatibility,
        ) &&
        sample.birthStreams.length > 0 &&
        sample.birthStates.length > 0 &&
        sample.packArtifacts.length > 0 &&
        sample.genesis.randomStreams.length > 0,
    ) &&
    samples.some((sample) =>
      sample.promotions.some(
        (promotion) =>
          promotion.receipts?.length > 0 &&
          promotion.receipts.every((receipt) => receipt.status === "committed") &&
          promotion.events?.length > 0,
      ),
    ) &&
    samples.some((sample) =>
      sample.compilations.some((compilation) => compilation.compiler && compilation.evidence),
    ) &&
    samples.some((sample) =>
      sample.costs?.some(
        (cost) =>
          cost.kind === "model_attempt" &&
          cost.status === "succeeded" &&
          Number.isSafeInteger(cost.costMicrousd) &&
          cost.costMicrousd >= 0 &&
          sample.forks.some(({ manifest }) => manifest.branchTimelineId === cost.timelineId) &&
          sample.usage?.some(
            (usage) =>
              usage.runId === cost.runId &&
              usage.timelineId === cost.timelineId &&
              usage.category === "model_call" &&
              usage.status === "succeeded" &&
              usage.quantities.calls > 0,
          ),
      ),
    ) &&
    evals.some(
      ({ rubric }) =>
        rubric.rubric === "Kirk-2026-12-07" &&
        rubric.compileValidity.passed === 2 &&
        rubric.compileValidity.total === 2 &&
        rubric.clarificationQuality.passed === 2 &&
        rubric.clarificationQuality.total === 2 &&
        rubric.previewSuccess.passed === 2 &&
        rubric.previewSuccess.total === 2 &&
        rubric.unsupportedAssumptionRate === 0 &&
        rubric.costMicrousd.compiler === 0,
    ) &&
    attacks.length > 0 &&
    attacks.every((attack) => attack.status === "passed");
  return { status: complete ? "passed" : "failed", samples, evals, attacks };
}

const schema = await json(path.join(root, "schemas/wave7-evidence-manifest.schema.json"));
const ajv = new Ajv({ allErrors: true });
const validate = ajv.compile(schema);

async function hostedStep(directory, command, candidate) {
  const { record, digest } = await readHostedEvidence(directory, { command, candidate });
  assert.equal(record.environment, "staging");
  assert.equal(record.world, "worlds/fixture");
  assert.equal(record.outcome, "passed");
  assert.equal(record.failure, undefined);
  const deployedAt = Date.parse(record.deploy.completedAt);
  const startedAt = Date.parse(record.startedAt);
  const finishedAt = Date.parse(record.finishedAt);
  assert.ok(deployedAt <= startedAt && startedAt <= finishedAt, "Invalid staging run chronology");
  const citation = {
    command,
    run: record.qualification?.runId,
    digest,
    candidate,
    deploy: record.deploy.runId,
    result: await json(path.join(directory, "out/wave7.json")),
  };
  return { citation, deployedAt, finishedAt };
}

export async function hostedQualification(candidate, startDirectory, finishDirectory) {
  if (startDirectory === undefined && finishDirectory === undefined) return { status: "pending" };
  assert.ok(
    startDirectory && finishDirectory,
    "Supply both --hosted-start-evidence and --hosted-evidence",
  );
  const { citation: start, finishedAt } = await hostedStep(
    startDirectory,
    "qualify:wave7:start:staging",
    candidate,
  );
  const {
    citation: finish,
    deployedAt,
    finishedAt: runFinishedAt,
  } = await hostedStep(finishDirectory, "qualify:wave7:staging", candidate);
  const hosted = { status: "passed", start, finish };
  const check = ajv.getSchema("#/properties/hostedQualification");
  assert.ok(check(hosted), JSON.stringify(check.errors));
  assert.equal(
    start.result.branchTimelineId,
    finish.result.branchTimelineId,
    "Different preview branches",
  );
  assert.equal(
    start.result.applicationRunId,
    finish.result.applicationRunId,
    "Different authoring runs",
  );
  assert.notEqual(start.run, finish.run, "Expected distinct qualification runs");
  assert.ok(
    start.deploy !== finish.deploy && finishedAt <= deployedAt,
    "Expected a staging redeploy between the two qualification runs",
  );
  // A retry can recover a preview completed before the retry started, but never before redeploy.
  const completedAt = Date.parse(finish.result.previewCompletedAt);
  assert.ok(
    deployedAt < completedAt &&
      completedAt <= runFinishedAt &&
      new Date(completedAt).toISOString() === finish.result.previewCompletedAt,
    "Expected a preview completed after redeploy and by the end of qualification",
  );
  return hosted;
}

export async function run() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      out: { type: "string" },
      "hosted-start-evidence": { type: "string" },
      "hosted-evidence": { type: "string" },
    },
  });
  assert.equal(
    git("status", "--porcelain"),
    "",
    "commit the frozen source candidate before qualification",
  );
  const candidate = {
    commit: git("rev-parse", "HEAD"),
    tree: git("rev-parse", "HEAD^{tree}"),
    clean: true,
  };
  const hosted = await hostedQualification(
    candidate.commit,
    values["hosted-start-evidence"],
    values["hosted-evidence"],
  );
  const out = path.resolve(values.out ?? path.join(root, ".qualification", `wave7-${Date.now()}`));
  await mkdir(path.dirname(out), { recursive: true });
  await mkdir(out, { recursive: false });
  const evidence = path.join(out, "evidence");
  const native = path.join(evidence, "native");
  await mkdir(native, { recursive: true });
  const matrix = await json(path.join(root, "scripts/ci/qualify-wave7-scenarios.json"));
  const commands = [];
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/API_KEY|CLOCKGROVE_MODEL_LIVE|WAKE_TRIAGE_CONFIG|MODERATION_SHADOW_CONFIG/u.test(key),
    ),
  );
  environment.CLOCKGROVE_WAVE6_NATIVE_CASE_RESULTS = native;
  environment.CLOCKGROVE_WAVE7_NATIVE_EVIDENCE = native;
  for (const [index, suite] of matrix.suites.entries()) {
    const report = path.join(evidence, `suite-${index}.json`);
    const args = [
      ...suite.args,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${report}`,
    ];
    // Decision: the Wave 5 local suite deadline, 15 minutes, also bounds each Wave 7 suite.
    const result = await ownedSubprocess("pnpm", args, {
      cwd: root,
      env: environment,
      timeoutMs: 15 * 60_000,
      echo: true,
    });
    commands.push({
      command: ["pnpm", ...args],
      status: result.status,
      timedOut: result.timedOut === true,
      error: result.error ? String(result.error) : null,
      report: path.relative(out, report),
    });
  }
  // Wave 7 §18 names these complete local qualification paths in addition to the exact cases.
  for (const qualification of matrix.qualifications) {
    const result = await ownedSubprocess("pnpm", [qualification], {
      cwd: root,
      env: environment,
      timeoutMs: 15 * 60_000,
      echo: true,
    });
    const report = path.join(evidence, `${qualification.replaceAll(":", "-")}.log`);
    await writeFile(report, result.stdout + result.stderr);
    commands.push({
      command: ["pnpm", qualification],
      status: result.status,
      timedOut: result.timedOut === true,
      error: result.error ? String(result.error) : null,
      report: path.relative(out, report),
    });
  }
  const evalResult = await ownedSubprocess("pnpm", ["eval:authoring"], {
    cwd: root,
    env: environment,
    timeoutMs: 15 * 60_000,
    echo: true,
  });
  await writeFile(path.join(evidence, "authoring-eval.log"), evalResult.stdout + evalResult.stderr);
  commands.push({
    command: ["pnpm", "eval:authoring"],
    status: evalResult.status,
    timedOut: evalResult.timedOut === true,
    error: evalResult.error ? String(evalResult.error) : null,
    report: "evidence/authoring-eval.log",
  });
  const reports = [];
  for (const directory of [evidence, native]) {
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(directory, name);
      try {
        reports.push({ file: path.relative(out, file), report: await json(file) });
      } catch (error) {
        commands.push({
          command: ["read-report", path.relative(out, file)],
          status: 1,
          report: String(error.message),
        });
      }
    }
  }
  const rows = matrix.cases.map((row) => {
    const proofs = row.proofs.map((proof) => caseStatus(reports, proof));
    return {
      ...row,
      proofs,
      status:
        proofs.length > 0 && proofs.every((proof) => proof.status === "passed")
          ? "passed"
          : "failed",
    };
  });
  const provenance = nativeProvenance(reports, rows);
  const checklist = matrix.checklist.map((row) => ({
    ...row,
    status: checklistStatus(row, rows, commands, provenance),
  }));
  const versions = {};
  for (const [name, paths] of Object.entries(matrix.versionPaths)) {
    const files = git("ls-files", ...paths)
      .split("\n")
      .filter(Boolean)
      .sort();
    versions[name] = {
      digest: hash(
        (
          await Promise.all(
            files.map(async (file) => `${file}\0${hash(await readFile(path.join(root, file)))}`),
          )
        ).join("\n"),
      ),
      files: files.length,
    };
  }
  const failed = rows.filter((row) => row.status !== "passed").map((row) => row.id);
  const scenarioDecision =
    failed.length === 0 &&
    provenance.status === "passed" &&
    commands.every((command) => command.status === 0 && !command.timedOut && !command.error)
      ? "passed"
      : "failed";
  const manifest = {
    manifestVersion: 1,
    candidate,
    versions,
    provenance,
    scenarioDecision,
    commands,
    cases: rows,
    checklist,
    hostedQualification: hosted,
    deviations: matrix.deviations,
    exitDecision:
      scenarioDecision === "passed" &&
      checklist.every((row) => row.status === "passed" || row.id === "landings") &&
      commands.every((command) => command.status === 0 && !command.timedOut && !command.error)
        ? "qualified-locally"
        : "not-qualified",
  };
  assert.ok(validate(manifest), JSON.stringify(validate.errors));
  assert.equal(
    git("rev-parse", "HEAD"),
    candidate.commit,
    "candidate changed during qualification",
  );
  assert.equal(git("status", "--porcelain"), "", "source changed during qualification");
  await writeFile(path.join(out, "wave7-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", {
    flag: "wx",
  });
  await chmod(path.join(out, "wave7-manifest.json"), 0o444);
  console.log(`Wave 7: ${manifest.exitDecision}; ${path.join(out, "wave7-manifest.json")}`);
  process.exitCode = manifest.exitDecision === "qualified-locally" ? 0 : 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await run();
