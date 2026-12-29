// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.2
// test-claim: The first changed pond decision uses both recorded choices and both private-cognition
//   ceilings
import type { PrivacyCeiling } from "@clockgrove/contracts";
import { firstPreviewDecisionChange } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { replayUtilityCounterfactual, type UtilityAnswer } from "../src/index.js";
import { food, needs, utilityWorld, WITH } from "./decisions.scenario.js";
import { advanceInput, applyCommand, routineTracesOf, runChain } from "./environment.scenario.js";

it("compares the first recorded choice with the no-pond control under both cognition ceilings", async () => {
  const initial = [needs(0, 0, 6000)];
  const controlWorld = await utilityWorld(WITH({ initial }));
  const previewWorld = await utilityWorld(
    WITH({ initial, items: [{ id: "pond-1", kind: "water", at: [2000, 0], quantity: 500 }] }),
  );
  const ceiling: PrivacyCeiling = { version: 1, allowedCategories: ["private_cognition"] };
  const control = { ceiling, choices: routineTracesOf(runChain(controlWorld, "no-pond", 3000n)) };
  const preview = { ceiling, choices: routineTracesOf(runChain(previewWorld, "pond", 3000n)) };
  const decision = {
    label: "consequence",
    status: "changed",
    simulationTime: "0",
    actorId: "t-weather",
    control: { kind: "stay", targetObjectId: null },
    preview: { kind: "seek-water", targetObjectId: "pond-1" },
  };
  expect(firstPreviewDecisionChange(control, preview)).toEqual(decision);
  const chunked = routineTracesOf(runChain(previewWorld, "pond-stepped", 3000n, 1));
  expect(firstPreviewDecisionChange(preview, { ceiling, choices: chunked })).toEqual({
    label: "consequence",
    status: "unchanged",
  });
  expect(firstPreviewDecisionChange({ ceiling, choices: [] }, preview)).toEqual({
    ...decision,
    control: null,
  });
  expect(firstPreviewDecisionChange(control, { ceiling, choices: [] })).toEqual({
    ...decision,
    preview: null,
  });
  const hidden = {
    ceiling: { version: 1, allowedCategories: ["public_scene"] } satisfies PrivacyCeiling,
    get choices(): never {
      throw new Error("withheld source was read");
    },
  };
  expect(firstPreviewDecisionChange(control, hidden)).toEqual({
    label: "consequence",
    status: "withheld",
  });
  expect(firstPreviewDecisionChange(hidden, preview)).toEqual({
    label: "consequence",
    status: "withheld",
  });
});

async function meal(distance = 0) {
  const world = await utilityWorld(
    WITH({
      ...(distance ? { initial: [needs(8000, 0, 0)] } : {}),
      items: [food("bin-a", [distance, 0]), food("bin-b", [distance, 0])],
      ambiguity: { schemaVersion: 2, conditions: [{ kind: "score-margin", maxMarginBp: 0 }] },
    }),
  );
  const point = {
    id: "routine.meal",
    trigger: { kind: "score-margin", maxMargin: 0n },
    scope: { actorIds: ["t-weather"] },
    candidates: "kernel-valid",
    signatureScope: "actor",
    marginBuckets: { noneMax: 0n, smallMax: 5n },
    features: ["hunger"],
    modelAlias: "decision",
    confidenceThreshold: 5500,
    budget: { maxCalls: 1, maxMicrousd: 100 },
    fallback: "utility-top-pick",
  } as const;
  return (answers: UtilityAnswer[], maxInputs = Math.max(answers.length, 1), maxEvents = 4096) => {
    const input = advanceInput(world, "live-meal", 2500n, maxInputs, maxEvents);
    const { pack } = input.pack;
    const utility = {
      ...pack.policy.utility!,
      decisionPoints: {
        schemaVersion: 1,
        points: [{ ...point, id: "routine.elsewhere", scope: { actorIds: ["other"] } }, point],
      } as const,
    };
    const policy = { ...pack.policy, utility };
    const call = applyCommand(world, {
      ...input,
      pack: { ...input.pack, pack: { ...pack, policy } },
      policies: { ...input.policies, policy },
      retainUtilityInputs: true,
      ...(answers.length ? { utilityAnswers: answers } : {}),
    });
    const outcome = call.calls[0]!.outcome;
    if (!outcome.ok) throw new Error("expected a dispatched meal");
    return outcome.result;
  };
}

it("executes a declared menu pick, retaining the fixed alternative for preview and replay", async () => {
  const play = await meal();
  const run = (...answers: UtilityAnswer[]) => play(answers[0] === undefined ? [] : answers);
  const fixed = { kind: "seek-food", targetObjectId: "bin-a" };
  const chosen = { kind: "seek-food", targetObjectId: "bin-b" };
  const live = run("seek-food:bin-b");
  expect(live.utilityDecisions).toMatchObject([
    {
      trace: { selectedAction: fixed },
      record: {
        actorId: "t-weather",
        pointId: "routine.meal",
        status: "picked",
        fallback: "seek-food:bin-a",
        choice: "seek-food:bin-b",
      },
    },
  ]);
  expect(live.decisionDrafts).toMatchObject([
    { kind: "routine", decision: { selectedAction: chosen } },
    { kind: "planning-request", decision: { fallbackAction: fixed } },
  ]);
  expect(live.events.find((event) => event.type === "resource.consumed")?.payload).toMatchObject({
    objectId: "bin-b",
    quantity: 2,
  });
  expect(run(live.utilityDecisions![0]!.record)).toEqual(live);
  expect(
    replayUtilityCounterfactual(live.utilityInputs![0], live.decisionDrafts[0]!.decision, [
      { kind: "need", need: "hunger", value: 3500 },
    ]),
  ).toMatchObject({
    status: "compared",
    actual: { trace: { selectedAction: chosen } },
    hypothetical: { trace: { selectedAction: fixed } },
  });
  const waiting = run("stay:", "stay:");
  expect(waiting.utilityDecisions?.map(({ record }) => record.choice)).toEqual(["stay:", "stay:"]);
  expect(waiting.events.filter((event) => event.type === "routine.selected")).toHaveLength(1);
  expect(waiting.events.some((event) => event.type === "resource.consumed")).toBe(false);
  for (const [answer, status] of [
    [undefined, "off"],
    [null, "unavailable"],
    ["seek-food:other", "invalid"],
  ] as const) {
    const result = run(answer);
    expect(run(result.utilityDecisions![0]!.record)).toEqual(result);
    expect(result.utilityDecisions).toMatchObject([
      { record: { status, modelChoice: null, choice: "seek-food:bin-a" } },
    ]);
    expect(
      result.events.find((event) => event.type === "resource.consumed")?.payload,
    ).toMatchObject({ objectId: "bin-a", quantity: 2 });
  }
});

it("refuses an accessor answer without letting it change the planned meal", async () => {
  const play = await meal();
  let reads = 0;
  const answers = Object.defineProperty([], 0, {
    enumerable: true,
    get: () => (++reads === 1 ? "seek-food:other" : "seek-food:bin-b"),
  });
  expect(play(answers)).toEqual(play(["seek-food:other"]));
  expect(reads).toBe(0);
});

it("replays the event limit that deferred a change of routine", async () => {
  const play = await meal(3000);
  const live = play(["seek-food:bin-a", "stay:"], 2, 3);
  expect(live.schedules.map((item) => item.dueAt)).toEqual([1000n]);
  expect(
    play(
      live.utilityDecisions!.map(({ record }) => record),
      2,
      3,
    ),
  ).toEqual(live);
  expect(live.utilityDecisions).toMatchObject([
    { record: { choice: "seek-food:bin-a" } },
    { record: { choice: "stay:" }, deferred: true },
  ]);
});
