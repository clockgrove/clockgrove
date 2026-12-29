// test-tier: 0
// test-seconds: 1
// test-claim: Examining here and removing a support reveal no unseen room or load.
import { lookAsVisitor } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { chairSource } from "../../simulator/test/damage-inputs.js";
import { living } from "./living-lighthouse.js";

it("leaves an unseen place and a falling load unnamed", async () => {
  const world = await living(
    await chairSource(
      {
        structure: [
          { id: "beacon.chair", part: "post", bears: 30000 },
          { id: "beacon.desk", part: "panel", restsOn: ["beacon.chair"], bears: 0 },
        ],
      },
      [{ subject: "visitor", fact: "senses", value: ["touch"], status: "confirmed" }],
    ),
  );
  await world.join("ada");
  const hall = world.state().visitors![0]!.spaceId;
  expect(
    lookAsVisitor({ ...world.policy, bodySenses: ["touch"] }, hall, world.state()),
  ).toMatchObject({ name: "Somewhere", entities: [] });
  expect
    .soft(await world.act("ada", "visitor.examine", { target: "here" }))
    .toMatchObject({ examined: { name: "Somewhere" } });
  const lifted = await world.act("ada", "visitor.mobility", {
    action: { kind: "pickup", objectId: "beacon.chair" },
  });
  expect(lifted.refusal).toBeUndefined();
  expect(world.thing("beacon.desk")?.damage?.fallen).toBeDefined();
});
