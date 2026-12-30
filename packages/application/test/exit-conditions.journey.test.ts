// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: A request or shared load cannot lend another walker the leader's help or item.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { living, PLAYERS } from "./living-lighthouse.js";

const keeper = "beacon.master";
const chest = decodeOpaqueId("beacon.chest", "ObjectId");
const hammer = "beacon.hammer";
const to = "beacon.gallery";

async function hall() {
  const world = await living(
    (policy) => ({
      ...policy,
      carrying: true,
      spaces: policy.spaces.map(({ denyEntry: _, ...room }) =>
        room.id !== "beacon.hall"
          ? room
          : {
              ...room,
              exits: [
                { name: "wall", to, way: { high: true } },
                { name: "rope", to, way: { steady: true } },
                {
                  name: "forge",
                  to,
                  requires: { entityId: hammer, state: "held", reason: "Bring the hammer." },
                },
              ],
            },
      ),
      entities: policy.entities.map((item) =>
        item.id === keeper ? { ...item, manner: { heeds: ["go", "lift", "take"] } } : item,
      ),
      mobility: {
        ...policy.mobility!,
        archetypes: policy.mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      },
    }),
    [
      { subject: "visitor", fact: "hands", value: 3, status: "confirmed" },
      { subject: chest, fact: "size", value: "two-person", status: "confirmed" },
    ],
  );
  await world.join("ada");
  await world.join("bo");
  const request = (exit: string) =>
    world.act("ada", "visitor.ask", { characterId: keeper, action: { kind: "go", exit } });
  const steady = async () => {
    await world.act("ada", "visitor.commons", {
      action: { kind: "steady", exit: "rope", personId: PLAYERS.bo },
    });
    expect(
      (
        await world.act("bo", "visitor.commons", {
          action: { kind: "accept", help: "steady", exit: "rope", personId: PLAYERS.ada },
        })
      ).code,
    ).toBeUndefined();
  };
  return { world, request, steady };
}

it("explains missing help to the asker and lets the keeper take a steadied rope", async () => {
  const { world, request, steady } = await hall();
  expect((await request("wall")).refusal).toMatchObject({
    code: "declined",
    reason: "The keeper needs a leg up to take wall.",
  });
  expect((await request("rope")).refusal).toMatchObject({
    code: "declined",
    reason: "The keeper needs someone to steady rope.",
  });
  expect(world.thing(keeper)?.spaceId).toBe("beacon.hall");
  await steady();
  expect((await request("rope")).code).toBeUndefined();
  expect(world.thing(keeper)?.spaceId).toBe(to);
  expect(world.body("bo")?.spaceId).toBe("beacon.hall");
});

it("checks the keeper's own hands on request", async () => {
  const { world, request } = await hall();
  const reason = "The keeper cannot take forge. Bring the hammer.";
  expect((await request("forge")).refusal).toMatchObject({ code: "declined", reason });
  const took = await world.act("ada", "visitor.ask", {
    characterId: keeper,
    action: { kind: "take", objectId: hammer },
  });
  expect(took.refusal).toBeUndefined();
  expect((await request("forge")).refusal).toBeUndefined();
  for (const id of [keeper, hammer]) expect(world.thing(id)?.spaceId).toBe(to);
});

it("names the bearer missing the piece and moves both with help on the rope", async () => {
  const { world, steady } = await hall();
  expect(
    (await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: hammer } }))
      .code,
  ).toBeUndefined();
  const reason = "The keeper cannot take forge. Bring the hammer.";
  const raised = await world.act("ada", "visitor.commons", {
    action: { kind: "lift", objectId: chest, personId: keeper },
  });
  expect(raised.refusal).toBeUndefined();
  expect(raised.types).toContain("lift.raised");
  const go = (exit: string) => world.act("ada", "visitor.move", { exit });
  expect((await go("forge")).refusal).toMatchObject({ code: "state-condition", reason });
  expect((await go("rope")).code).toBe("unsteady");
  for (const id of [keeper, chest, hammer]) expect(world.thing(id)?.spaceId).toBe("beacon.hall");
  expect(world.body("ada")?.spaceId).toBe("beacon.hall");
  await steady();
  expect((await go("rope")).types).toContain("lift.carried");
  for (const id of [keeper, chest, hammer]) expect(world.thing(id)?.spaceId).toBe(to);
  expect(world.body("ada")?.spaceId).toBe(to);
});

it("refuses a second visitor without the piece whichever bearer leads", async () => {
  const { world } = await hall();
  expect(
    (await world.act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: hammer } }))
      .code,
  ).toBeUndefined();
  await world.play(["ada", { kind: "lift", objectId: chest, personId: PLAYERS.bo }]);
  const raised = await world.play([
    "bo",
    { kind: "accept", help: "lift", objectId: chest, personId: PLAYERS.ada },
  ]);
  expect(raised.types).toContain("lift.raised");
  expect((await world.act("ada", "visitor.move", { exit: "forge" })).refusal).toMatchObject({
    code: "state-condition",
    reason: "Whoever lifts with you cannot take forge. Bring the hammer.",
  });
  expect((await world.act("bo", "visitor.move", { exit: "forge" })).refusal).toMatchObject({
    code: "state-condition",
    reason: "Bring the hammer.",
  });
  for (const player of ["ada", "bo"] as const)
    expect(world.body(player)?.spaceId).toBe("beacon.hall");
  expect(world.thing(chest)?.spaceId).toBe("beacon.hall");
});
