import { decodeOpaqueId } from "@clockgrove/contracts";
import type { DecisionTrace } from "@clockgrove/domain";
import { expect, it, vi } from "vitest";
import {
  type CapturedUtilityDecision,
  canonicalSerialize,
  replayUtilityCounterfactual,
  scoreUtility,
} from "../src/index.js";
import * as scorer from "../src/systems/utility/score.js";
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
  const captures: { capture: CapturedUtilityDecision; trace: DecisionTrace }[] = [];
  const original = scorer.scoreUtility;
  const spy = vi
    .spyOn(scorer, "scoreUtility")
    .mockImplementation((state, actor, at, policy, commandId, cognition) => {
      const result = original(state, actor, at, policy, commandId, cognition);
      captures.push({
        capture: {
          schemaVersion: 1,
          evaluator: { name: "clockgrove.routine-utility", version: 1 },
          manifest: world.template.pack.pack,
          state,
          actorId: actor.objectId,
          commandId: decodeOpaqueId(commandId, "CommandId"),
          simulationTime: at,
          randomState: world.template.randomState,
          ...(cognition === undefined ? {} : { learnedCognition: cognition }),
        },
        trace: result.trace,
      });
      return result;
    });
  let run;
  try {
    run = applyCommand(world, advanceInput(world, "unchanged-counterfactual", 4000n));
  } finally {
    spy.mockRestore();
  }
  const recorded = routineTracesOf(run);
  const boundary = captures.find(
    ({ capture }) =>
      capture.simulationTime === 1000n && capture.state.simulationTime < capture.simulationTime,
  )!;
  expect(boundary).toBeDefined();
  expect(recorded).toContainEqual(boundary.trace);
  const before = canonicalSerialize(boundary.capture);
  const result = replayUtilityCounterfactual(boundary.capture, boundary.trace, [
    { kind: "need", need: "hunger", value: 3500 },
  ]);
  expect(result.status).toBe("compared");
  if (result.status !== "compared") throw new Error("comparison expected");
  const { outcomeLinks: _links, ...trace } = boundary.trace;
  expect(result.actual.trace).toEqual(trace);
  expect(result.selection).toBe("unchanged");
  expect(result.hypothetical.trace.candidates[0]!.features.hunger).toBe(3500n);
  expect(canonicalSerialize(boundary.capture)).toBe(before);
});
