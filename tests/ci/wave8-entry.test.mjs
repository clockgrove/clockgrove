import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import { expect, it } from "vitest";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const declaration = JSON.parse(read("scripts/ci/wave8-entry.json"));
const schema = new Ajv({ strict: false }).compile(
  JSON.parse(read("schemas/wave8-entry.schema.json")),
);
function validate(value) {
  if (!schema(value)) throw new Error(JSON.stringify(schema.errors));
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
  for (const step of value.northStar) {
    if (step.scenario && !ids.includes(step.scenario)) throw new Error("missing scenario");
    if (step.journey) {
      file(step.journey);
      if (!read(step.journey).includes(JSON.stringify(step.test)))
        throw new Error("missing test name");
    }
  }
  for (const point of value.failurePoints) {
    if (point.status === "existing") {
      if (!point.injection) throw new Error("missing injection");
      file(point.injection.file);
      if (!read(point.injection.file).includes(JSON.stringify(point.injection.test)))
        throw new Error("missing injection test");
    }
  }
  return true;
}
it("accepts the frozen Wave 8 declaration and rejects missing identities, duplicates and reference-world names", () => {
  expect(validate(declaration)).toBe(true);
  for (const mutate of [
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
