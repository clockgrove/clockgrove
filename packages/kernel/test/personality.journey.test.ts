// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0
// test-claim: Declared Personality preferences and aversions change equal-state routine targets
//   with deterministic traces; absence stays neutral
import { createWorldState, personalitySchema } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { canonicalSerialize } from "../src/index.js";
import { food, utilityWorld, WITH } from "./decisions.scenario.js";
import { advanceInput, applyCommand, routineTracesOf } from "./environment.scenario.js";

it("uses declared place preferences and aversions without changing neutral decisions", async () => {
  const world = await utilityWorld(
    WITH({
      actors: [
        ["left", null],
        ["right", null],
      ],
      items: [food("a", [2000, 0]), food("b", [2000, 0])],
    }),
  );
  const neutral = routineTracesOf(applyCommand(world, advanceInput(world, "neutral", 1000n)));
  expect(neutral.slice(0, 2).map((t) => t.selectedAction.targetObjectId)).toEqual(["a", "a"]);
  expect(neutral[0]!.candidates[1]!.features).not.toHaveProperty("personalityPreference");
  const state = createWorldState({
    ...world.state,
    entities: world.state.entities.map((entity) =>
      entity.needs === undefined
        ? entity
        : {
            ...entity,
            personality: personalitySchema.parse({
              traits: [],
              preferences: entity.objectId === "left" ? ["a"] : [],
              aversions: entity.objectId === "right" ? ["a"] : [],
              communicationStyle: "plain",
            }),
          },
    ),
  });
  const personalized = { ...world, state };
  const input = advanceInput(personalized, "personality", 1000n);
  const first = applyCommand(personalized, input);
  const traces = routineTracesOf(first).slice(0, 2);
  expect(traces.map((t) => t.selectedAction.targetObjectId)).toEqual(["a", "b"]);
  expect(
    traces.map((t) =>
      t.candidates
        .slice(1)
        .map((c) => [c.features.personalityPreference, c.features.personalityAversion]),
    ),
  ).toEqual([
    [
      [10000n, 0n],
      [0n, 0n],
    ],
    [
      [0n, 10000n],
      [0n, 0n],
    ],
  ]);
  const second = applyCommand(personalized, input);
  expect(
    canonicalSerialize({
      state: second.world.state,
      events: second.events,
      traces: routineTracesOf(second),
    }),
  ).toBe(
    canonicalSerialize({
      state: first.world.state,
      events: first.events,
      traces: routineTracesOf(first),
    }),
  );
});
