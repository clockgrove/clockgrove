import assert from "node:assert/strict";
import test from "node:test";
import { caseStatus } from "../../scripts/ci/qualify-wave7.mjs";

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
  assert.equal(caseStatus([], proof).status, "failed");
  for (const status of ["failed", "pending", "skipped", "todo"])
    assert.equal(caseStatus([receipt(status)], proof).status, "failed");
  assert.equal(caseStatus([receipt("passed", "launcher")], proof).status, "failed");
  assert.equal(caseStatus([receipt("passed")], proof).status, "passed");
  assert.equal(caseStatus([receipt("passed"), receipt("failed")], proof).status, "failed");
});
