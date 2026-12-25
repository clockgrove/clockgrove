import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import { hostedRecord, writeHostedEvidence } from "../../scripts/ci/hosted-qualification.mjs";
import {
  caseStatus,
  checklistStatus,
  hostedQualification,
  nativeProvenance,
} from "../../scripts/ci/qualify-wave7.mjs";

test("Wave 7 evidence requires exact passing test status, including native child receipts", () => {
  const proof = {
    file: "apps/runtime/test/scenario.postgres.test.ts",
    name: "scenario proves isolation",
  };
  const receipt = (status, name = proof.name) => ({
    file: "evidence/native/result.json",
    report: {
      testResults: [
        { name: `/checkout/${proof.file}`, assertionResults: [{ fullName: name, status }] },
      ],
    },
  });
  const nativeReceipt = (status) => ({
    file: "evidence/native/child.native-cases.json",
    report: { file: proof.file, launcher: "launcher", cases: [{ fullName: proof.name, status }] },
  });
  assert.equal(caseStatus([nativeReceipt("passed")], proof).status, "passed");
  assert.equal(caseStatus([nativeReceipt("failed")], proof).status, "failed");
  assert.equal(caseStatus([nativeReceipt("skipped")], proof).status, "failed");
  assert.equal(caseStatus([nativeReceipt("passed"), receipt("failed")], proof).status, "failed");
  assert.equal(caseStatus([], proof).status, "failed");
  for (const status of ["failed", "pending", "skipped", "todo"])
    assert.equal(caseStatus([receipt(status)], proof).status, "failed");
  assert.equal(caseStatus([receipt("passed", "launcher")], proof).status, "failed");
  assert.equal(caseStatus([receipt("passed")], proof).status, "passed");
  assert.equal(caseStatus([receipt("passed"), receipt("failed")], proof).status, "failed");
});

test("Wave 7 native provenance rejects absent evidence and unpassed native identities", async () => {
  const absent = nativeProvenance([], []);
  assert.equal(absent.status, "failed");
  const schema = JSON.parse(
    await readFile(
      new URL("../../schemas/wave7-evidence-manifest.schema.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(Object.keys(absent).sort(), schema.properties.provenance.required.toSorted());
  const report = {
    file: "native/test.ts",
    name: "native test",
    completed: true,
    genesis: { randomStreams: [{ seed: "declared" }] },
    forks: [],
    birthStreams: [],
    birthStates: [],
    packArtifacts: [],
    promotions: [],
    compilations: [],
  };
  const receipts = [
    { file: "sample.json", report },
    {
      file: "status.json",
      report: {
        file: report.file,
        cases: [{ fullName: report.name, status: "failed" }],
      },
    },
  ];
  assert.equal(nativeProvenance(receipts, []).samples.length, 0);
  receipts[1].report.cases[0].status = "passed";
  assert.equal(nativeProvenance(receipts, []).samples.length, 1);
  assert.equal(nativeProvenance(receipts, []).status, "failed");
});

test("Wave 7 exit qualification row requires native provenance and every terminal command", () => {
  const row = { id: "exit-15", cases: ["scenario"] };
  const cases = [{ id: "scenario", status: "passed" }];
  const provenance = { status: "passed" };
  assert.equal(checklistStatus(row, cases, [{ status: 0 }], provenance), "passed");
  for (const commands of [
    [],
    [{ status: 1 }],
    [{ status: 0, timedOut: true }],
    [{ status: 0, error: "lost result" }],
  ])
    assert.equal(checklistStatus(row, cases, commands, provenance), "pending");
  assert.equal(checklistStatus(row, cases, [{ status: 0 }], { status: "failed" }), "pending");
  assert.equal(checklistStatus(row, [], [{ status: 0 }], provenance), "pending");
});

test("Wave 7 binds the same preview across two staging deploys of one candidate", async () => {
  const candidate = "a".repeat(40);
  assert.deepEqual(await hostedQualification(candidate), { status: "pending" });
  const directory = await mkdtemp(path.join(tmpdir(), "wave7-"));
  const finishCommand = "qualify:wave7:staging";
  const artifact = async (command, deploy, run, result, completedAt) => {
    const finish = command === finishCommand;
    const dir = await mkdtemp(path.join(directory, "step-"));
    await mkdir(path.join(dir, "out"));
    await writeFile(path.join(dir, "out/wave7.json"), JSON.stringify(result));
    const digest = await writeHostedEvidence(
      dir,
      hostedRecord({
        command,
        candidate,
        deploy: {
          commit: candidate,
          runId: deploy,
          completedAt: completedAt ?? (finish ? "2026-12-15T11:00:00Z" : "2026-12-15T10:00:00Z"),
        },
        startedAt: finish ? "2026-12-15T11:01:00.000Z" : "2026-12-15T10:01:00.000Z",
        finishedAt: finish ? "2026-12-15T11:02:00.000Z" : "2026-12-15T10:02:00.000Z",
        qualification: { runId: run },
      }),
    );
    return { dir, citation: { command, candidate, deploy, run, result, digest } };
  };
  const startResult = {
    status: "passed",
    applicationRunId: "authoring-1",
    branchTimelineId: "branch-1",
    state: "preview_applying",
    revision: 4,
    previewReceipts: [],
    promotionReceipts: [],
  };
  const finishResult = {
    ...startResult,
    state: "preview_ready",
    revision: 5,
    // The first resume committed on the new deploy before this retry started.
    previewCompletedAt: "2026-12-15T11:00:30.000Z",
    previewReceipts: ["command-1"],
  };
  try {
    const start = await artifact("qualify:wave7:start:staging", "80", "90", startResult);
    const finish = await artifact(finishCommand, "10", "11", finishResult);
    assert.deepEqual(await hostedQualification(candidate, start.dir, finish.dir), {
      status: "passed",
      start: start.citation,
      finish: finish.citation,
    });
    await assert.rejects(hostedQualification(candidate, start.dir), /Supply both/);
    await assert.rejects(
      hostedQualification("b".repeat(40), start.dir, finish.dir),
      /another candidate/,
    );
    await assert.rejects(hostedQualification(candidate, finish.dir, start.dir), /another command/);
    const stale = await artifact(finishCommand, "80", "11", finishResult);
    await assert.rejects(hostedQualification(candidate, start.dir, stale.dir), /redeploy/);
    const reversed = await artifact(
      finishCommand,
      "10",
      "11",
      finishResult,
      "2026-12-15T10:01:30Z",
    );
    await assert.rejects(hostedQualification(candidate, start.dir, reversed.dir), /redeploy/);
    const repeated = await artifact(finishCommand, "10", "90", finishResult);
    await assert.rejects(
      hostedQualification(candidate, start.dir, repeated.dir),
      /distinct qualification runs/,
    );
    for (const change of [
      { applicationRunId: "other" },
      { branchTimelineId: "other" },
      { status: "hosted only" },
      { revision: 4 },
      { previewCompletedAt: undefined },
      { previewCompletedAt: "2026-12-15T10:59:59.999Z" },
      { previewCompletedAt: "2026-12-15T11:00:00.000Z" },
      { previewCompletedAt: "2026-12-15T11:02:00.001Z" },
      { state: "preview_applying" },
      { previewReceipts: [] },
      { promotionReceipts: ["unexpected"] },
    ]) {
      const invalid = await artifact(finishCommand, "10", "11", { ...finishResult, ...change });
      await assert.rejects(
        hostedQualification(candidate, start.dir, invalid.dir),
        assert.AssertionError,
      );
    }
    await writeFile(path.join(start.dir, "out/wave7.json"), "{}");
    await assert.rejects(hostedQualification(candidate, start.dir, finish.dir), /files differ/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
