import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type PolicyCompileRefusal, skillSections } from "@clockgrove/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalSerialize,
  compileSkillPolicy,
  evaluateBoundPolicy,
  evaluateCompiledPolicy,
  freezeCompiledPolicyInputs,
  replayPolicyCounterfactual,
} from "../src/index.js";

const path = "skills/snack-dish/SKILL.md";
const fixture = readFileSync(
  new URL(`./fixtures/compiled-policy/${path}`, import.meta.url),
  "utf8",
);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const grants = ["perception.list"];
const document = (content: string) => ({
  path,
  documentId: "document-fixture-snack-dish",
  version: 1,
  state: "active" as const,
  sourceHash: sha256(content),
  content,
});
const heading = "## Compiled policy\n";
const authoredTable = () =>
  JSON.parse(skillSections(fixture).get("Compiled policy")?.join("\n").trim().slice(8, -4) ?? "");
const withTable = (table: unknown) =>
  `${fixture.split(heading)[0]}${heading}\`\`\`json\n${JSON.stringify(table)}\n\`\`\`\n`;
const compile = () => {
  const result = compileSkillPolicy(document(fixture), grants);
  if (result.status !== "compiled") throw new Error(`fixture compilation refused: ${result.code}`);
  return result;
};
describe("compiled snack-dish skill", () => {
  it("pins the artifact bytes from the adopted document version and its content address", () => {
    const golden = readFileSync(
      new URL("./fixtures/compiled-policy/snack-dish.golden.json", import.meta.url),
      "utf8",
    ).trimEnd();
    const first = compile();
    expect(canonicalSerialize(first.artifact)).toBe(golden);
    expect(first.artifactHash).toBe(sha256(golden));
    expect(first.artifactHash).toBe(
      "3008f310c9d3cf891c897156782c524f3ce1023536efaad0facc0d35d1025dd9",
    );
    expect(compile()).toEqual(first);
    expect(Object.isFrozen(first.artifact.rules[0]?.when)).toBe(true);
    const next = compileSkillPolicy({ ...document(fixture), version: 2 }, grants);
    expect(next).toMatchObject({ status: "compiled", artifact: { source: { version: 2 } } });
    expect(next).not.toMatchObject({ artifactHash: first.artifactHash });
  });

  it("refuses each out-of-contract candidate without producing an artifact", () => {
    const table = authoredTable();
    const first = table.rules[0];
    const changeRule = (rule: unknown) => ({ ...table, rules: [rule] });
    const large = {
      ...table,
      rules: Array.from({ length: 32 }, () => first),
    };
    const wide = withTable(large);
    expect(Buffer.byteLength(wide)).toBeLessThan(8192);
    const cases: readonly [string, readonly string[], PolicyCompileRefusal][] = [
      [withTable({ ...table, loop: "forever" }), grants, "unbounded_construct"],
      [
        withTable({ ...table, rules: Array.from({ length: 33 }, () => table.rules[1]) }),
        grants,
        "unbounded_construct",
      ],
      [
        withTable(changeRule({ ...first, when: [{ field: "secret", band: "3" }] })),
        grants,
        "undeclared_input",
      ],
      [
        withTable(changeRule({ ...first, proposal: { kind: "execute-tool" } })),
        grants,
        "output_refused",
      ],
      [withTable({ ...table, fallback: "terminate" }), grants, "output_refused"],
      [fixture, [], "capability_not_granted"],
      [wide, grants, "artifact_too_large"],
    ];
    for (const [content, held, code] of cases)
      expect(compileSkillPolicy(document(content), held)).toEqual({ status: "refused", code });
    expect(compileSkillPolicy({ ...document(fixture), content: `${fixture}\n` }, grants)).toEqual({
      status: "refused",
      code: "invalid_source",
    });
  });

  it("evaluates ordered rules and abstains on unfamiliar or unmatched inputs without ports", () => {
    const compiled = compile();
    const observed = { appetite: 7500, visible: true, familiar: 7500 };
    const familiar = freezeCompiledPolicyInputs(observed);
    observed.appetite = 0;
    const reordered = freezeCompiledPolicyInputs({ visible: true, familiar: 7500, appetite: 7500 });
    const lessHungry = freezeCompiledPolicyInputs({
      appetite: 5000,
      visible: true,
      familiar: 7500,
    });
    const unseen = freezeCompiledPolicyInputs({ appetite: 7500, visible: false, familiar: 7500 });
    const outside = freezeCompiledPolicyInputs({ appetite: 4999, visible: true, familiar: 7500 });
    const unknownBelief = freezeCompiledPolicyInputs({ appetite: 7500, visible: true });
    const unexpected = () => {
      throw new Error("evaluation accessed an external port");
    };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(unexpected);
    const random = vi.spyOn(Math, "random").mockImplementation(unexpected);
    const now = vi.spyOn(Date, "now").mockImplementation(unexpected);
    const evaluations = (() => {
      try {
        return [familiar, reordered, lessHungry, unseen, outside, unknownBelief].map((manifest) =>
          evaluateCompiledPolicy(compiled, manifest),
        );
      } finally {
        fetch.mockRestore();
        random.mockRestore();
        now.mockRestore();
      }
    })();
    const [first, second, third, ...abstentions] = evaluations;
    expect(first?.outcome).toEqual({
      status: "proposed",
      ruleIndex: 0,
      proposal: {
        kind: "seek-food",
        targetObjectId: "fixture.snack-dish",
      },
    });
    expect(canonicalSerialize(second)).toBe(canonicalSerialize(first));
    expect(third?.outcome).toEqual({
      status: "proposed",
      ruleIndex: 1,
      proposal: { kind: "stay" },
    });
    expect(abstentions.map(({ outcome }) => outcome)).toEqual(
      Array.from({ length: 3 }, () => ({ status: "abstained", reason: "novel" })),
    );
    expect(new Set(evaluations.map(({ resultHash }) => resultHash)).size).toBe(5);
    const manifestHash = sha256(canonicalSerialize(familiar));
    expect(first?.inputManifestHash).toBe(manifestHash);
    expect(first?.resultHash).toBe(
      sha256(canonicalSerialize([compiled.artifactHash, manifestHash, 1])),
    );
  });
});

describe("binding-aware policy evaluation", () => {
  it("retains reproducible adoption inputs and prioritizes invalidation over novelty", () => {
    const compiled = compile();
    const binding = {
      bindingId: "adoption-1",
      adoptionOrdinal: 1,
      artifactHash: compiled.artifactHash,
      status: "active" as const,
    };
    const manifest = freezeCompiledPolicyInputs({ appetite: 7500, visible: true, familiar: 7500 });
    const first = evaluateBoundPolicy(compiled, binding, manifest);
    expect(first.outcome).toEqual({
      status: "evaluated",
      ruleIndex: 0,
      proposal: { kind: "seek-food", targetObjectId: "fixture.snack-dish" },
    });
    expect(first.resultHash).toBe(
      sha256(
        canonicalSerialize([
          compiled.artifactHash,
          sha256(canonicalSerialize(manifest)),
          1,
          binding,
          first.outcome,
        ]),
      ),
    );
    expect(evaluateBoundPolicy(compiled, first.binding, first.inputManifest)).toEqual(first);
    const novel = freezeCompiledPolicyInputs({});
    expect(evaluateBoundPolicy(compiled, binding, novel).outcome).toEqual({
      status: "abstained",
      reason: "novel",
    });
    expect(evaluateBoundPolicy(compiled, { ...binding, status: "stale" }, novel).outcome).toEqual({
      status: "invalidated",
      reason: "stale",
    });
    const guarded = {
      ...compiled,
      get artifact(): typeof compiled.artifact {
        throw new Error("inactive binding evaluated artifact");
      },
    };
    for (const status of ["stale", "expired", "retired"] as const) {
      const recorded = evaluateBoundPolicy(guarded, { ...binding, status }, manifest);
      expect(recorded.inputManifest).toEqual(manifest);
      expect(evaluateBoundPolicy(guarded, recorded.binding, recorded.inputManifest)).toEqual(
        recorded,
      );
    }
    for (const status of ["expired", "retired"] as const)
      expect(evaluateBoundPolicy(compiled, { ...binding, status }, novel).outcome).toEqual({
        status: "abstained",
        reason: status,
      });
    expect(
      evaluateBoundPolicy(compiled, { ...binding, adoptionOrdinal: 2 }, manifest).resultHash,
    ).not.toBe(first.resultHash);
  });
});

it("reproduces a recorded learned decision before replacing a declared policy input", () => {
  const policy = compile();
  const binding = {
    bindingId: "first-adoption",
    adoptionOrdinal: 1,
    artifactHash: policy.artifactHash,
    status: "active" as const,
  };
  const inputs = freezeCompiledPolicyInputs({ appetite: 7500, visible: true, familiar: 7500 });
  const evaluation = evaluateBoundPolicy(policy, binding, inputs);
  const recorded = { ...evaluation, worldRevision: "7" };
  const change = { kind: "policy-input", field: "appetite", value: 5000 };
  const compare = (interventions: unknown) =>
    replayPolicyCounterfactual(policy, recorded, interventions);
  expect(compare([change])).toMatchObject({
    status: "compared",
    selection: "changed",
    actual: {
      label: "actual",
      evaluation: {
        outcome: {
          status: "evaluated",
          ruleIndex: 0,
          proposal: { kind: "seek-food", targetObjectId: "fixture.snack-dish" },
        },
      },
    },
    hypothetical: {
      label: "hypothetical",
      evaluation: {
        outcome: { status: "evaluated", ruleIndex: 1, proposal: { kind: "stay" } },
        inputManifest: { values: { appetite: 5000, visible: true, familiar: 7500 } },
      },
    },
  });
  expect(compare([{ ...change, value: 9000 }])).toMatchObject({
    status: "compared",
    selection: "unchanged",
  });
  expect(compare([{ ...change, field: "familiar", value: 2000 }])).toMatchObject({
    status: "compared",
    hypothetical: { evaluation: { outcome: { status: "abstained", reason: "novel" } } },
  });
  expect(compare([change, change])).toEqual({
    status: "unsupported",
    reason: "multiple-interventions",
  });
  for (const replacement of [
    { ...change, field: "visible" },
    { ...change, field: "other" },
    { ...change, value: 10001 },
    { ...change, value: 0.25 },
  ])
    expect(compare([replacement])).toEqual({ status: "unsupported", reason: "intervention" });
  for (const mismatch of [
    { ...recorded, resultHash: "altered" },
    { ...recorded, binding: { ...binding, adoptionOrdinal: 2 } },
    { ...recorded, outcome: { status: "abstained" as const, reason: "novel" as const } },
  ])
    expect(replayPolicyCounterfactual(policy, mismatch, [change, change])).toEqual({
      status: "baseline_mismatch",
    });
  expect(
    replayPolicyCounterfactual(
      { ...policy, artifact: { ...policy.artifact, rules: [] } },
      recorded,
      [change],
    ),
  ).toEqual({ status: "baseline_mismatch" });
  expect(replayPolicyCounterfactual(undefined, recorded, [change])).toEqual({
    status: "unavailable",
    reason: "missing-input",
  });
  expect(inputs.values).toEqual({ appetite: 7500, visible: true, familiar: 7500 });
});
