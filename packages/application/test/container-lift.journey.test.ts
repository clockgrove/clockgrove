// test-tier: 0
// test-seconds: 1
// test-claim: Two visitors lift a load from an open chest only on agreement and exclude a third claimant until set-down.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { living, PLAYERS } from "./living-lighthouse.js";

it("takes a shared load out of an open chest on the last yes", async () => {
  const objectId = decodeOpaqueId("beacon.hammer", "ObjectId");
  const containerId = "beacon.chest";
  const world = await living(
    (policy) => ({
      ...policy,
      carrying: true,
      entities: policy.entities.map((item) =>
        item.id === containerId ? { ...item, discoverBy: "touch" } : item,
      ),
    }),
    [{ subject: objectId, fact: "people", value: 2, status: "confirmed" }],
  );
  for (const who of ["ada", "bo", "cal"] as const) {
    await world.join(who);
    await world.act(who, "visitor.sense", { action: { kind: "touch" } });
  }
  const hand = (kind: string) =>
    world.act("ada", "visitor.mobility", { action: { kind, objectId, containerId: "Chest" } });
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
  const claim = () =>
    world.act("cal", "visitor.commons", { action: { kind: "own-claim", objectId } });
  expect((await claim()).code).toBe("target-unreachable");
  expect((await world.play(["ada", { kind: "let-go" }])).types).toEqual(["lift.set-down"]);
  expect(world.thing(objectId)?.containment?.containerId).toBeUndefined();
  expect((await claim()).types).toContain("visitor.commons");
});
