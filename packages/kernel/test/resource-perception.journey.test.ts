// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.1
// test-claim: A fixture actor finds and eats distant food by smell and replays the recorded
//   decisions offline
import { withResourcePerception } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel, type UtilityAnswer } from "../src/index.js";
import { food, needs, utilityWorld, WITH } from "./decisions.scenario.js";
import { advanceInput } from "./environment.scenario.js";

it("seeks and eats a distant meal by smell and replays the recorded decisions offline", async () => {
  const world = await utilityWorld(
    WITH({
      initial: [needs(8000, 0, 0)],
      items: [food("dish", [4000, 0], 2)],
      ambiguity: { schemaVersion: 2, conditions: [{ kind: "score-margin", maxMarginBp: 10000 }] },
    }),
  );
  const input = advanceInput(world, "meal", 2500n);
  const { pack } = input.pack;
  expect(pack.policy.utility!.perceptionRange).toBe(3000n);
  const point = {
    id: "routine.meal",
    trigger: { kind: "declared-ambiguity" },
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
  const behavior = {
    ...pack.policy,
    utility: {
      ...pack.policy.utility!,
      decisionPoints: { schemaVersion: 1, points: [point] } as const,
    },
  };
  const senses = {
    version: 3,
    modalities: [
      { modality: "smell", range: 4000 },
      { modality: "sight", range: 3999 },
    ],
    attention: [],
    occlusions: [],
    access: [],
    subscribers: [],
    viewers: [],
  };
  function run(modalities?: string[], overrides = {}, utilityAnswers?: UtilityAnswer[]) {
    const policy = withResourcePerception(behavior, {
      actors: ["t-weather"],
      ...(modalities && { resourceModalities: modalities }),
      policy: { ...senses, ...overrides },
    });
    const outcome = executeWorldKernel(
      {
        ...input,
        pack: { ...input.pack, pack: { ...pack, policy } },
        policies: { ...input.policies, policy },
        ...(utilityAnswers && { utilityAnswers }),
      },
      { mode: "test" },
    );
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    return outcome.result;
  }
  const observerId = "t-weather";
  for (const control of [
    run(),
    run(["sight"]),
    run(["smell"], { access: [{ observerId, effect: "reduce" }] }),
    run(["smell"], { attention: [{ observerId, modality: "smell" }] }),
    run(["smell"], { occlusions: [{ observerId, modality: "smell" }] }),
  ]) {
    expect(control.decisionDrafts[0]?.decision).toMatchObject({ selectedAction: { kind: "stay" } });
    expect(control.events.some((event) => event.type === "resource.consumed")).toBe(false);
  }
  const sight = run(["sight"], { modalities: [{ modality: "sight", range: 4000 }] });
  expect(sight.decisionDrafts[0]?.decision).toMatchObject({
    selectedAction: { kind: "seek-food", targetObjectId: "dish" },
  });
  const live = run(["smell"]);
  expect(
    live.events.filter((event) => event.type.startsWith("movement.")).map((event) => event.type),
  ).toEqual(["movement.started", "movement.completed"]);
  expect(live.utilityDecisions?.[0]).toMatchObject({
    trace: {
      selectedAction: { kind: "seek-food", targetObjectId: "dish" },
      perceptionRefs: ["perceived:dish@0"],
    },
    record: { actorId: observerId, status: "off", fallback: "seek-food:dish" },
  });
  expect(
    live.events.filter((event) => event.type === "resource.consumed").map((event) => event.payload),
  ).toMatchObject([{ objectId: "dish", consumerId: observerId, quantity: 2 }]);
  expect(
    run(
      ["smell"],
      {},
      live.utilityDecisions!.map(({ record }) => record),
    ),
  ).toEqual(live);
});
