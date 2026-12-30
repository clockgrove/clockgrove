// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: Examination, falling loads and fatal warnings keep unseen rooms and loads unnamed.
import { lookAsVisitor } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { chairSource } from "../../simulator/test/damage-inputs.js";
import { living } from "./living-lighthouse.js";

it("leaves an unseen place and a falling load unnamed", async () => {
  const world = await living(
    await chairSource(
      {
        structure: [
          { id: "beacon.glass", part: "post", bears: 30000 },
          { id: "beacon.desk", part: "panel", restsOn: ["beacon.glass"], bears: 0 },
        ],
      },
      [{ subject: "visitor", fact: "senses", value: ["touch"], status: "confirmed" }],
    ),
  );
  await world.join("ada");
  const hall = world.state().visitors![0]!.spaceId;
  expect(
    lookAsVisitor({ ...world.policy, bodySenses: ["touch"] }, hall, world.state(), [], "public"),
  ).toMatchObject({ name: "Somewhere", entities: [] });
  expect
    .soft(await world.act("ada", "visitor.examine", { target: "here" }))
    .toMatchObject({ examined: { name: "Somewhere" } });
  const strike = { toolId: "beacon.hammer", targetId: "beacon.glass", use: "strike" };
  const warning = await world.act("ada", "visitor.use", strike);
  expect(warning.refusal).toMatchObject({
    code: "confirmation-required",
    reason: "This will permanently break it.",
  });
  expect(warning.events).toEqual([]);
  const struck = await world.act("ada", "visitor.use", {
    ...strike,
    confirmCommandId: warning.commandId,
  });
  expect(struck.refusal).toBeUndefined();
  expect(world.thing("beacon.desk")?.damage?.fallen).toBeDefined();
});

it("keeps both places unnamed in a sightless player's fatal warning", async () => {
  const world = await living(
    (policy) => ({
      ...policy,
      game: { ...policy.game, harm: true },
      playerNeeds: {
        setback: {
          wakeSpaceId: "beacon.gallery",
          healthCost: 1700,
          drop: "all",
          extinguish: false,
        },
      },
    }),
    [{ subject: "visitor", fact: "senses", value: ["touch"], status: "confirmed" }],
  );
  await world.join("ada");
  world.critical("ada");
  const warning = await world.act("ada", "visitor.care", {
    action: { kind: "fatal", agree: ["harm", "fatal"] },
  });
  expect(warning.refusal).toMatchObject({
    code: "confirmation-required",
    reason:
      "You will die and wake with 8300 health. You will drop everything you carry here. No saved points will be erased. Take the fatal step?",
  });
});
