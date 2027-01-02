// test-tier: 0
// test-seconds: 0.1
// test-claim: Compiles a governed skill to a pinned artifact, refuses unsafe tables, and evaluates
//   a frozen situation without ports

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  DEFAULT_CONSOLIDATION_POLICY,
  type DistillationDecisionChoice,
  decodeOpaqueId,
  type PolicyCompileRefusal,
  skillSections,
} from "@clockgrove/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalSerialize,
  compileSkillPolicy,
  distillDecisionChoices,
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

describe("journal decision distillation compiler foundation", () => {
  it("compiles only a unanimous bounded band with exact citations and preserves novelty", () => {
    const scope = {
      tenantId: decodeOpaqueId("tenant-fixture", "TenantId"),
      worldId: decodeOpaqueId("world-fixture", "WorldId"),
      timelineId: decodeOpaqueId("timeline-fixture", "TimelineId"),
      actorId: decodeOpaqueId("actor-fixture", "ObjectId"),
    };
    const choices: DistillationDecisionChoice[] = Array.from({ length: 51 }, (_, index) => ({
      scope,
      eventId: `choice-${51 - index}`,
      actorSequence: 51 - index,
      status: "picked",
      choice: "compiled_routine",
      inputs: [{ kind: "need", name: "appetite", feature: "hunger", bands: ["0", "1", "2", "3"] }],
      inputManifest: freezeCompiledPolicyInputs({ appetite: 7500 }),
      proposal: { kind: "stay" },
      requiredCapabilities: [],
    }));
    const distill = (rows: readonly DistillationDecisionChoice[], hasOlderChoices = false) =>
      distillDecisionChoices({
        scope,
        consolidationId: "consolidation:fixture",
        choices: rows,
        hasOlderChoices,
        policy: DEFAULT_CONSOLIDATION_POLICY,
        grantedCapabilities: [],
      });
    expect(distill(choices.slice(0, 19))).toEqual({
      status: "abstained",
      reason: "insufficient-choices",
    });
    const first = distill(choices.slice(0, 20));
    expect(first.status).toBe("proposed");
    const mixed = choices.map((row, i) =>
      i < 20 ? row : { ...row, inputManifest: freezeCompiledPolicyInputs({ appetite: 1000 }) },
    );
    expect(distill(mixed, true)).toEqual({ status: "abstained", reason: "incomplete-window" });
    expect(distill(mixed, false)).toEqual(first);
    const proposed = distill(choices);
    expect(distill(choices, true)).toEqual(proposed);
    if (proposed.status !== "proposed") throw new Error(proposed.reason);
    expect(proposed.choiceEventIds).toEqual(
      Array.from({ length: 50 }, (_, index) => `choice-${51 - index}`),
    );
    expect(proposed.compiled.artifact.decisionChoiceEventIds).toEqual(proposed.choiceEventIds);
    expect(proposed.compiled.artifact.rules).toEqual([
      { when: [{ field: "appetite", band: "3" }], proposal: { kind: "stay" } },
    ]);
    expect(distill(choices)).toEqual(proposed);
    expect(
      evaluateBoundPolicy(
        proposed.compiled,
        {
          bindingId: "binding-fixture",
          adoptionOrdinal: 1,
          artifactHash: proposed.compiled.artifactHash,
          status: "active",
        },
        freezeCompiledPolicyInputs({ appetite: 7500 }),
      ).outcome,
    ).toEqual({ status: "evaluated", ruleIndex: 0, proposal: { kind: "stay" } });
    expect(
      evaluateCompiledPolicy(proposed.compiled, freezeCompiledPolicyInputs({ appetite: 1000 }))
        .outcome,
    ).toEqual({ status: "abstained", reason: "novel" });
    for (const change of [
      { choice: "full_turn" as const },
      { status: "failed" as const },
      { proposal: undefined },
    ]) {
      const rows = [...choices];
      rows[49] = { ...choices[49]!, ...change };
      expect(distill(rows)).toEqual({ status: "abstained", reason: "disagreement" });
    }
    const ignored = [...choices];
    ignored[50] = { ...choices[50]!, choice: "full_turn" };
    expect(distill(ignored)).toEqual(proposed);
    const ungranted = choices.map((row) => ({ ...row, requiredCapabilities: ["world:command"] }));
    expect(distill(ungranted)).toEqual({ status: "abstained", reason: "compiler-refused" });
    expect(proposed.compiled.artifact.inputs[0]?.bands).toEqual(["3"]);
    const invalid = choices.map((row) => ({
      ...row,
      inputs: [
        { kind: "need" as const, name: "appetite", feature: "unknown", bands: ["3" as const] },
      ],
    }));
    expect(distill(invalid)).toEqual({ status: "abstained", reason: "invalid-evidence" });
    const malformed = choices.map((row) => ({
      ...row,
      proposal: { kind: "execute-tool" } as unknown as DistillationDecisionChoice["proposal"],
    }));
    expect(distill(malformed)).toEqual({ status: "abstained", reason: "compiler-refused" });
  });
});
