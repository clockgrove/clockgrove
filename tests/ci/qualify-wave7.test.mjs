import assert from "node:assert/strict";
import { test } from "vitest";
import { caseStatus, checklistStatus, nativeProvenance } from "../../scripts/ci/qualify-wave7.mjs";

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

test("Wave 7 native provenance rejects absent evidence and unpassed native identities", () => {
  assert.equal(nativeProvenance([], []).status, "failed");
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
