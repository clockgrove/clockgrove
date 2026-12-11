import { readFileSync } from "node:fs";

const freeze = JSON.parse(
  readFileSync(new URL("../../tests/ci/wave8-entry.json", import.meta.url)),
);
export const SCENARIO_IDS = Object.freeze(freeze.scenarios.map(({ id }) => id));
// Wave 8 §16.1: every scenario must satisfy every obligation.
export const SCENARIO_OBLIGATIONS = Object.freeze([
  "journal",
  "projection",
  "schedule",
  "decision",
  "cognition",
  "client",
  "replay",
  "branch",
  "privacy",
  "recovery",
  "state-hash",
]);

function proofStatus(reports, proof) {
  const valid =
    proof &&
    typeof proof.file === "string" &&
    /^[\w.-]+(?:\/[\w.-]+)+$/u.test(proof.file) &&
    !proof.file.split("/").some((part) => part === "." || part === "..") &&
    typeof proof.name === "string" &&
    proof.name.length > 0 &&
    (proof.launcher === undefined ||
      (typeof proof.launcher === "string" && proof.launcher.length > 0));
  const matches = [];
  if (valid) {
    for (const entry of Array.isArray(reports) ? reports : []) {
      const { file: receipt, report } = entry ?? {};
      const native = typeof report?.file === "string" && Array.isArray(report.cases);
      if (proof.launcher !== undefined && (!native || report.launcher !== proof.launcher)) continue;
      const suites =
        proof.launcher !== undefined
          ? [{ name: report.file, assertionResults: report.cases }]
          : (report?.testResults ??
            (native ? [{ name: report.file, assertionResults: report.cases }] : []));
      if (!Array.isArray(suites)) continue;
      for (const suite of suites) {
        const file = typeof suite?.name === "string" ? suite.name.replaceAll("\\", "/") : "";
        if (file !== proof.file && !file.endsWith(`/${proof.file}`)) continue;
        if (!Array.isArray(suite.assertionResults)) continue;
        for (const test of suite.assertionResults) {
          if (test?.fullName === proof.name)
            matches.push({ receipt, status: test.status, name: test.fullName });
        }
      }
    }
  }
  return {
    ...proof,
    status: matches.length === 1 && matches[0].status === "passed" ? "passed" : "failed",
    receipts: matches,
  };
}

export function evaluateScenarioMatrix(declaration, reports) {
  const declared = Array.isArray(declaration?.scenarios) ? declaration.scenarios : [];
  const errors = [];
  for (const row of declared) {
    if (!SCENARIO_IDS.includes(row?.id)) errors.push(`unknown scenario: ${row?.id}`);
    for (const key of Object.keys(row?.obligations ?? {}))
      if (!SCENARIO_OBLIGATIONS.includes(key)) errors.push(`unknown obligation: ${row?.id}/${key}`);
  }
  const scenarios = SCENARIO_IDS.map((id) => {
    const rows = declared.filter((row) => row?.id === id);
    if (rows.length !== 1) errors.push(`expected one scenario: ${id}, found ${rows.length}`);
    const obligations = SCENARIO_OBLIGATIONS.map((obligation) => {
      const declaredProofs = rows.length === 1 ? rows[0].obligations?.[obligation] : undefined;
      const proofs = Array.isArray(declaredProofs)
        ? declaredProofs.map((proof) => proofStatus(reports, proof))
        : [];
      return {
        obligation,
        status:
          proofs.length > 0 && proofs.every((proof) => proof.status === "passed")
            ? "passed"
            : "failed",
        proofs,
      };
    });
    return {
      id,
      status: obligations.every((cell) => cell.status === "passed") ? "passed" : "failed",
      obligations,
    };
  });
  return {
    status:
      errors.length === 0 && scenarios.every((row) => row.status === "passed")
        ? "passed"
        : "failed",
    errors,
    scenarios,
  };
}
