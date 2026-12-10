import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import {
  evaluateScenarioMatrix,
  SCENARIO_IDS,
  SCENARIO_OBLIGATIONS,
} from "../../scripts/ci/scenario-matrix.mjs";

const proof = {
  file: "apps/runtime/test/scenario.long-run.test.ts",
  name: "scenario proves its claim",
};
const declaration = () => ({
  scenarios: SCENARIO_IDS.map((id) => ({
    id,
    obligations: Object.fromEntries(SCENARIO_OBLIGATIONS.map((key) => [key, [proof]])),
  })),
});
const receipt = (status = "passed", name = proof.name, file = `/checkout/${proof.file}`) => ({
  file: "result.json",
  report: { testResults: [{ name: file, assertionResults: [{ fullName: name, status }] }] },
});

test("scenario matrix requires every frozen row and obligation to have one exact passing test status", () => {
  assert.equal(evaluateScenarioMatrix(declaration(), [receipt()]).status, "passed");
  for (const status of ["failed", "skipped", "pending", "todo", null])
    assert.equal(evaluateScenarioMatrix(declaration(), [receipt(status)]).status, "failed");
  for (const reports of [
    [],
    [receipt("passed", "renamed")],
    [receipt(), receipt()],
    [receipt(), receipt("skipped")],
    [receipt("passed", proof.name, `wrong${proof.file}`)],
    [null, { report: { testResults: [null] } }],
  ])
    assert.equal(evaluateScenarioMatrix(declaration(), reports).status, "failed");
  for (const id of SCENARIO_IDS) {
    const missing = declaration();
    missing.scenarios = missing.scenarios.filter((row) => row.id !== id);
    const result = evaluateScenarioMatrix(missing, [receipt()]);
    assert.equal(result.status, "failed");
    assert.equal(result.scenarios.length, SCENARIO_IDS.length);
    assert.equal(
      result.scenarios.find((row) => row.id === id).obligations.length,
      SCENARIO_OBLIGATIONS.length,
    );
    for (const key of SCENARIO_OBLIGATIONS) {
      const missingCell = declaration();
      delete missingCell.scenarios.find((row) => row.id === id).obligations[key];
      assert.equal(evaluateScenarioMatrix(missingCell, [receipt()]).status, "failed");
    }
  }
  for (const mutate of [
    (d) => d.scenarios.push(d.scenarios[0]),
    (d) => d.scenarios.push({ id: "invented", obligations: {} }),
    (d) => {
      d.scenarios[0].obligations.invented = [proof];
    },
    (d) => {
      d.scenarios[0].obligations.journal = [];
    },
    (d) => {
      d.scenarios[0].obligations.journal = [{ file: proof.file, marker: proof.name }];
    },
  ]) {
    const changed = declaration();
    mutate(changed);
    assert.equal(evaluateScenarioMatrix(changed, [receipt()]).status, "failed");
  }
  const native = {
    file: "child.native-cases.json",
    report: { file: proof.file, cases: [{ fullName: proof.name, status: "passed" }] },
  };
  assert.equal(evaluateScenarioMatrix(declaration(), [native]).status, "passed");
  const scoped = declaration();
  for (const row of scoped.scenarios)
    for (const key of SCENARIO_OBLIGATIONS)
      row.obligations[key] = [{ ...proof, launcher: "expected launcher" }];
  assert.equal(evaluateScenarioMatrix(scoped, [native]).status, "failed");
  native.report.launcher = "other launcher";
  assert.equal(evaluateScenarioMatrix(scoped, [native]).status, "failed");
  native.report.launcher = "expected launcher";
  assert.equal(evaluateScenarioMatrix(scoped, [native]).status, "passed");
  assert.equal(evaluateScenarioMatrix(scoped, [native, receipt("skipped")]).status, "passed");
  const disguised = receipt();
  disguised.report.launcher = "expected launcher";
  assert.equal(evaluateScenarioMatrix(scoped, [disguised]).status, "failed");
  native.report.cases[0].status = "pending";
  assert.equal(evaluateScenarioMatrix(declaration(), [native]).status, "failed");
});

test("scenario declaration retains all frozen obligations and leaves unimplemented native claims failed", () => {
  const declared = JSON.parse(
    readFileSync(new URL("../../scripts/ci/scenario-matrix.json", import.meta.url)),
  );
  assert.deepEqual(
    declared.scenarios.map((row) => row.id),
    SCENARIO_IDS,
  );
  for (const row of declared.scenarios)
    assert.deepEqual(Object.keys(row.obligations), SCENARIO_OBLIGATIONS);
  const result = evaluateScenarioMatrix(declared, []);
  assert.equal(result.errors.length, 0);
  assert.equal(result.status, "failed");
  assert.equal(
    result.scenarios.flatMap((row) => row.obligations).every((cell) => cell.status === "failed"),
    true,
  );
});
