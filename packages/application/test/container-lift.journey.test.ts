// test-tier: 0
// test-seconds: 1
// test-claim: Two visitors lift a load from an open chest only on agreement and set it down loose.
import { expect, it } from "vitest";
import { living, PLAYERS } from "./living-lighthouse.js";

it("takes a shared load out of an open chest on the last yes", async () => {
  const objectId = "beacon.hammer";
  const containerId = "beacon.chest";
  const world = await living(
    (policy) => ({ ...policy, carrying: true }),
    [{ subject: objectId, fact: "people", value: 2, status: "confirmed" }],
  );
  await world.join("ada");
  await world.join("bo");
  const hand = (kind: string) =>
    world.act("ada", "visitor.mobility", { action: { kind, objectId, containerId } });
  expect((await hand("placeInContainer")).types).toContain("visitor.mobility");
  expect((await hand("removeFromContainer")).code).toBe("too-much");
  const ask = await world.play(["ada", { kind: "lift", objectId, personId: PLAYERS.bo }]);
  expect(ask.types).toEqual(["lift.asked"]);
  expect(world.thing(objectId)?.containment?.containerId).toBe(containerId);
  const answer = await world.play([
    "bo",
    { kind: "accept", help: "lift", objectId, personId: PLAYERS.ada },
  ]);
  expect(answer.types).toEqual(["lift.answered", "lift.raised"]);
  expect(world.thing(objectId)?.containment).toEqual({ kind: "object", capacity: 1 });
  expect(world.lifts()).toMatchObject([
    { up: true, objectId, bearers: [{ personaId: PLAYERS.ada }, { personaId: PLAYERS.bo }] },
  ]);
  expect((await world.play(["ada", { kind: "let-go" }])).types).toEqual(["lift.set-down"]);
  expect(world.thing(objectId)?.containment?.containerId).toBeUndefined();
});
