import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import ts from "typescript";
import { expect, it } from "vitest";
import { scenarioInputs } from "../../apps/runtime/local/wave8-scenarios.ts";
import { QUALIFICATION_INPUTS } from "../../apps/runtime/src/qualification-scenarios.ts";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const declaration = JSON.parse(read("tests/ci/wave8-entry.json"));
const schema = new Ajv({ strict: false }).compile(
  JSON.parse(read("schemas/wave8-entry.schema.json")),
);
function hasTest(path, name) {
  const source = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
  let found = false;
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      let callee = node.expression;
      while (ts.isPropertyAccessExpression(callee) || ts.isCallExpression(callee))
        callee = callee.expression;
      const title = node.arguments[0];
      if (
        ts.isIdentifier(callee) &&
        ["it", "test"].includes(callee.text) &&
        title &&
        ts.isStringLiteralLike(title) &&
        title.text === name
      )
        found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
function validate(value) {
  if (!schema(value)) throw new Error(JSON.stringify(schema.errors));
  const gates = [
    "realtime",
    "conversations",
    "cognition:fibers",
    "beliefs",
    "consolidation",
    "learning",
    "rules",
    "timelines",
    "preview-security",
    "authoring",
    "promotion",
  ].map((gate) => `pnpm test:${gate}`);
  if (
    JSON.stringify(value.gates.map((gate) => gate.command).sort()) !== JSON.stringify(gates.sort())
  )
    throw new Error("missing or duplicate gate");
  const scripts = JSON.parse(read("package.json")).scripts;
  for (const gate of value.gates) {
    if (!scripts[gate.command.slice(5)]) throw new Error("missing gate command");
    if (
      gate.evidence.kind === "qualification" &&
      (gate.evidence.revision !== value.revision ||
        gate.evidence.runId !== value.qualification.runId ||
        gate.evidence.job !== "wave7-local")
    )
      throw new Error("gate qualification mismatch");
  }
  if (
    value.scenarioEvidence.revision !== value.revision ||
    value.scenarioEvidence.runId !== value.qualification.runId
  )
    throw new Error("scenario qualification mismatch");
  const assertionCount =
    value.scenarios
      .filter((scenario) => scenario.scenario)
      .reduce((sum, scenario) => sum + JSON.parse(read(scenario.scenario)).assertions.length, 0) +
    JSON.parse(read("worlds/fixture/scenarios/neutral-conformance.json")).assertions.length;
  if (assertionCount !== value.scenarioEvidence.assertionCount)
    throw new Error("scenario assertion count mismatch");
  const ids = value.scenarios.map((scenario) => scenario.id);
  if (new Set(ids).size !== ids.length) throw new Error("duplicate scenario");
  const file = (path) => {
    if (!existsSync(fileURLToPath(new URL(path, root)))) throw new Error(`missing file: ${path}`);
  };
  for (const scenario of value.scenarios) {
    if (
      /raccoon|stevie|gracie|green-lake/i.test(scenario.id) &&
      scenario.id !== "non-raccoon-conformance"
    )
      throw new Error("reference-world fixture name");
    for (const path of [
      scenario.scenario,
      scenario.golden,
      ...(scenario.proofs ?? []),
      ...(scenario.packs ?? []),
    ].filter(Boolean))
      file(path);
    if (scenario.scenario && JSON.parse(read(scenario.scenario)).name !== scenario.id)
      throw new Error("scenario identity mismatch");
  }
  for (const coverage of value.scenarioEvidence.coverage) {
    if (coverage.file) file(coverage.file);
    for (const id of coverage.scenarios)
      if (!ids.includes(id)) throw new Error("missing coverage scenario");
  }
  file(value.scenarioEvidence.native.file);
  for (const step of value.northStar) {
    if (step.scenario && !ids.includes(step.scenario)) throw new Error("missing scenario");
    if (step.journey) {
      file(step.journey);
      if (!hasTest(step.journey, step.test)) throw new Error("missing test name");
    }
  }
  for (const point of value.failurePoints) {
    if (point.status === "existing") {
      if (!point.injection) throw new Error("missing injection");
      file(point.injection.file);
      if (!hasTest(point.injection.file, point.injection.test))
        throw new Error("missing injection test");
    }
  }
  return true;
}
it("accepts the frozen Wave 8 declaration and rejects missing identities, duplicates and reference-world names", () => {
  expect(validate(declaration)).toBe(true);
  for (const mutate of [
    (v) => {
      v.gates[0].command = "pnpm test:absent";
    },
    (v) => {
      v.scenarioEvidence.assertionCount = 194;
    },
    (v) => {
      v.scenarioEvidence.coverage[0].scenarios[0] = "absent";
    },
    (v) => {
      v.scenarios[0].scenario = "missing.json";
    },
    (v) => {
      v.scenarios[0].golden = "missing.json";
    },
    (v) => {
      v.northStar[0].journey = "missing.test.ts";
    },
    (v) => {
      v.northStar[0].test = "absent-test-name";
    },
    (v) => {
      v.northStar[0].test = "fixture.keeper";
    },
    (v) => {
      v.failurePoints.find((point) => point.status === "existing").injection.test =
        "fixture.keeper";
    },
    (v) => {
      v.scenarios[1] = v.scenarios[0];
    },
    (v) => {
      v.scenarios[0].id = "stevie";
    },
  ]) {
    const changed = structuredClone(declaration);
    mutate(changed);
    expect(() => validate(changed)).toThrow();
  }
});

it("has the Worker accept each scenario as it is committed", async () => {
  const committed = (await scenarioInputs()).map(({ name, input }) => ({
    name,
    sha256: createHash("sha256").update(input).digest("hex"),
  }));
  expect(committed.filter(({ sha256 }) => !QUALIFICATION_INPUTS.has(sha256))).toEqual([]);
  expect(QUALIFICATION_INPUTS.size).toBe(committed.length);
});
