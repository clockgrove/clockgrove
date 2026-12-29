// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.1
// test-claim: Replays exact captured utility scoring before one need replacement and refuses
//   mismatches without effects; documents share the encoded nodes of what they have in common
import { decodeOpaqueId, type SharedCanonicalNodes } from "@clockgrove/contracts";
import type { DecisionTrace } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  type CapturedUtilityDecision,
  canonicalDocument,
  canonicalNode,
  canonicalSerialize,
  replayUtilityCounterfactual,
  scoreUtility,
} from "../src/index.js";
import { DEFAULT_UTILITY, food, utilityWorld, WITH } from "./decisions.scenario.js";
import { advanceInput, applyCommand, routineTracesOf } from "./environment.scenario.js";

it("reproduces captured utility evidence before one need replacement, without effects", async () => {
  const world = await utilityWorld(
    WITH({
      items: [food("bin", [2000, 0])],
      utility: { ...DEFAULT_UTILITY, expectationWeight: 100 },
      scripted: [
        {
          ref: "scripted:food",
          kind: "belief",
          actorId: "t-weather",
          targetObjectId: "bin",
          value: 1000,
          effectiveAt: 0n,
        },
      ],
    }),
  );
  const actor = world.state.entities.find((entity) => entity.needs !== undefined)!;
  const target = world.state.entities.find((entity) => entity.objectId === "bin")!;
  const captured: CapturedUtilityDecision = {
    schemaVersion: 1,
    evaluator: { name: "clockgrove.routine-utility", version: 1 },
    manifest: world.template.pack.pack,
    state: world.state,
    actorId: actor.objectId,
    commandId: decodeOpaqueId("counterfactual-recorded-command", "CommandId"),
    simulationTime: world.state.simulationTime,
    randomState: world.template.randomState,
    learnedCognition: {
      schemaVersion: 1,
      source: "learned",
      entries: [
        {
          ref: "learned:episode:food",
          kind: "memory",
          actorId: actor.objectId,
          targetObjectId: target.objectId,
          value: 2000,
          effectiveAt: world.state.simulationTime,
        },
      ],
    },
  };
  const base = {
    hunger: 3000n,
    thirst: 0n,
    wetness: 0n,
    rain: 0n,
    health: 10000n,
    uncomfortable: 0n,
    U: 10000n,
  };
  const recorded: DecisionTrace = {
    schemaVersion: 1,
    objectId: actor.objectId,
    inputRevision: 0n,
    simulationTime: world.state.simulationTime,
    policyVersion: "environment-test@1/clockgrove.routine-utility@1",
    selectionTier: "utility",
    candidates: [
      { action: { kind: "stay" }, features: base, score: 0n },
      {
        action: { kind: "seek-food", targetObjectId: target.objectId },
        features: {
          ...base,
          travelMs: 1000n,
          perceived: 10000n,
          remembered: 10000n,
          expectation: 3000n,
          freshness: 10000n,
        },
        score: 2300000n,
      },
    ],
    selectedAction: { kind: "seek-food", targetObjectId: target.objectId },
    perceptionRefs: ["perceived:bin@0"],
    beliefRefs: ["scripted:food"],
    memoryRefs: ["learned:episode:food"],
    randomDraws: [],
    outcomeLinks: [],
  };
  expect(
    scoreUtility(
      captured.state,
      actor,
      captured.simulationTime,
      captured.manifest.policy,
      captured.commandId,
      captured.learnedCognition,
    ).trace,
  ).toEqual(recorded);
  const before = canonicalSerialize(captured);
  const change = [{ kind: "need", need: "hunger", value: 0 }];
  const result = replayUtilityCounterfactual(
    captured,
    { ...recorded, outcomeLinks: ["plan:t-weather@0"] },
    change,
  );
  expect(result.status).toBe("compared");
  if (result.status !== "compared") throw new Error("comparison expected");
  const { outcomeLinks: _links, ...expectedActual } = recorded;
  expect(result.actual).toEqual({ label: "actual", trace: expectedActual });
  expect(result.hypothetical).toEqual({
    label: "hypothetical",
    trace: {
      ...expectedActual,
      candidates: [
        { action: { kind: "stay" }, features: { ...base, hunger: 0n }, score: 0n },
        {
          action: { kind: "seek-food", targetObjectId: target.objectId },
          features: {
            ...base,
            hunger: 0n,
            travelMs: 1000n,
            perceived: 10000n,
            remembered: 10000n,
            expectation: 3000n,
            freshness: 10000n,
          },
          score: -700000n,
        },
      ],
      selectedAction: { kind: "stay" },
    },
  });
  expect(result.selection).toBe("changed");
  expect(result.scope.evaluator).toBe("clockgrove.routine-utility");
  expect(result.scope.description).toContain("No movement");
  for (const intervention of [
    { kind: "need", need: "hunger", value: 3000 },
    { kind: "need", need: "thirst", value: 10000 },
  ]) {
    const unchanged = replayUtilityCounterfactual(captured, recorded, [intervention]);
    expect(unchanged.status === "compared" && unchanged.selection).toBe("unchanged");
  }
  for (const changes of [
    [],
    [{ kind: "need", need: "hunger", value: -1 }],
    [{ kind: "need", need: "thirst", value: 10001 }],
    [{ kind: "need", need: "hunger", value: 0.5 }],
    [{ kind: "need", need: "health", value: 0 }],
    [{ kind: "need", need: "hunger", value: 0, extra: true }],
  ]) {
    expect(replayUtilityCounterfactual(captured, recorded, changes)).toEqual({
      status: "unsupported",
      reason: "intervention",
    });
  }
  expect(replayUtilityCounterfactual(captured, recorded, [...change, ...change])).toEqual({
    status: "unsupported",
    reason: "multiple-interventions",
  });
  for (const mismatch of [
    { ...recorded, candidates: recorded.candidates.slice(0, 1) },
    {
      ...recorded,
      candidates: [
        { ...recorded.candidates[0]!, features: { ...base, hunger: 1n } },
        recorded.candidates[1]!,
      ],
    },
    { ...recorded, selectedAction: { kind: "stay" as const } },
    { ...recorded, beliefRefs: [] },
    { ...recorded, simulationTime: 1n as typeof recorded.simulationTime },
    { ...recorded, policyVersion: "other" },
  ])
    expect(replayUtilityCounterfactual(captured, mismatch, change)).toEqual({
      status: "baseline_mismatch",
    });
  expect(replayUtilityCounterfactual(undefined, recorded, change)).toEqual({
    status: "unavailable",
    reason: "missing-input",
  });
  expect(replayUtilityCounterfactual(captured, undefined, change)).toEqual({
    status: "unavailable",
    reason: "missing-input",
  });
  expect(
    replayUtilityCounterfactual(
      { ...captured, evaluator: { name: "model-turn", version: 1 } },
      recorded,
      change,
    ),
  ).toEqual({ status: "unsupported", reason: "evaluator" });
  expect(
    replayUtilityCounterfactual(
      { ...captured, schemaVersion: 2 } as unknown as CapturedUtilityDecision,
      recorded,
      change,
    ),
  ).toEqual({ status: "unavailable", reason: "incompatible-input" });
  expect(
    replayUtilityCounterfactual(
      { ...captured, randomState: undefined } as unknown as CapturedUtilityDecision,
      recorded,
      change,
    ),
  ).toEqual({ status: "unavailable", reason: "incompatible-input" });
  for (const simulationTime of [-1n, 1n << 63n, 0]) {
    expect(
      replayUtilityCounterfactual(
        { ...captured, state: { ...captured.state, simulationTime } } as CapturedUtilityDecision,
        recorded,
        change,
      ),
    ).toEqual({ status: "unavailable", reason: "incompatible-input" });
  }
  expect(canonicalSerialize(captured)).toBe(before);
});

it("replays an unchanged scheduled decision from its integrated scoring boundary", async () => {
  const world = await utilityWorld(WITH({ items: [] }));
  const run = applyCommand(world, {
    ...advanceInput(world, "unchanged-counterfactual", 4000n),
    retainUtilityInputs: true,
  });
  const outcome = run.calls[0]!.outcome;
  if (!outcome.ok || !outcome.result.utilityInputs)
    throw new Error("committed utility inputs expected");
  const recorded = routineTracesOf(run);
  const captures = outcome.result.utilityInputs;
  for (const capture of captures) {
    const text = canonicalSerialize(capture);
    const { node, bytes } = canonicalDocument(capture);
    expect(node).toEqual(JSON.parse(text)[1]);
    expect(bytes).toEqual(new TextEncoder().encode(text));
  }
  expect(captures).toHaveLength(recorded.length);
  const index = captures.findIndex(
    (capture) =>
      capture.simulationTime === 1000n && capture.state.simulationTime < capture.simulationTime,
  );
  expect(index).toBeGreaterThanOrEqual(0);
  const capture = captures[index]!;
  const before = canonicalSerialize(capture);
  const result = replayUtilityCounterfactual(capture, recorded[index], [
    { kind: "need", need: "hunger", value: 3500 },
  ]);
  expect(result.status).toBe("compared");
  if (result.status !== "compared") throw new Error("comparison expected");
  const { outcomeLinks: _links, ...trace } = recorded[index]!;
  expect(result.actual.trace).toEqual(trace);
  expect(result.selection).toBe("unchanged");
  expect(result.hypothetical.trace.candidates[0]!.features.hunger).toBe(3500n);
  expect(canonicalSerialize(capture)).toBe(before);
});

it("shares the node of a frozen record within a document, and across documents given one map", () => {
  const record = Object.freeze({ id: "crust", tags: Object.freeze(["bread"]) });
  const fieldsOf = (node: readonly unknown[]) =>
    (node[1] as [string, unknown][]).map(([, field]) => field);
  const shared: SharedCanonicalNodes = new WeakMap();
  const first = canonicalDocument({ here: record, there: record }, shared);
  const [here, there] = fieldsOf(first.node);
  expect(there).toBe(here);
  expect(fieldsOf(canonicalDocument({ again: record }, shared).node)[0]).toBe(here);
  const [mine, yours] = fieldsOf(canonicalDocument({ here: record, there: record }).node);
  expect(yours).toBe(mine);
  // What can still change is encoded each time.
  const open = { id: "crust" };
  const [before, after] = fieldsOf(canonicalDocument({ here: open, there: open }, shared).node);
  expect(after).not.toBe(before);
  expect(first.node).toEqual(canonicalNode({ here: record, there: record }));
});
