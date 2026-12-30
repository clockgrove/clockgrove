// test-tier: 1 (30s)
// test-seconds: 4
// test-claim: The lead holder supplies the key, and independent walkers still answer for their cargo.
// test-reason: Starts a world.
import { expect, it } from "vitest";
import { living, PLAYERS } from "./living-lighthouse.js";

const hall = "beacon.hall";
const gallery = "beacon.gallery";
const keeper = "beacon.master";
const animal = "beacon.pilot";
const lead = "beacon.hammer";
const key = "beacon.axe-01";

async function crossing(empty = false) {
  const world = await living(
    (policy) => ({
      ...policy,
      carrying: true,
      spaces: policy.spaces.map((room) =>
        room.id !== hall
          ? room
          : {
              ...room,
              exits: [
                {
                  name: "north",
                  to: gallery,
                  ...(empty
                    ? { way: { emptyHanded: true } }
                    : { requires: { entityId: key, state: "held", reason: "Bring the axe." } }),
                },
              ],
            },
      ),
      entities: policy.entities.map((item) =>
        item.id === keeper ? { ...item, manner: { heeds: ["take", "go"] } } : item,
      ),
    }),
    [
      { subject: lead, fact: "serves", value: "lead", status: "confirmed" },
      { subject: "beacon.pilot-kind", fact: "led", value: "comes", status: "confirmed" },
    ],
  );
  const go = (who: typeof keeper | typeof animal, toSpaceId: string) =>
    world.act(who, "character.go", { toSpaceId, reason: "The bell." });
  expect((await go(animal, hall)).refusal).toBeUndefined();
  await world.join("ada");
  const hand = (kind: string, objectId: string) =>
    world.act("ada", "visitor.mobility", { action: { kind, objectId } });
  expect((await hand("pickup", lead)).refusal).toBeUndefined();
  expect(
    (await world.act("ada", "visitor.use", { use: "lead", toolId: lead, targetId: animal }))
      .refusal,
  ).toBeUndefined();
  const ask = (action: object) => world.act("ada", "visitor.ask", { characterId: keeper, action });
  const take = async (objectId: string) => {
    expect((await ask({ kind: "take", objectId })).refusal).toBeUndefined();
  };
  const handOver = async () => {
    expect((await hand("drop", lead)).refusal).toBeUndefined();
    await take(lead);
  };
  const rooms = (...ids: string[]) => ids.map((id) => world.thing(id)?.spaceId);
  return { world, hand, ask, take, handOver, rooms, walk: () => go(keeper, gallery) };
}

it("a resident brings the animal only when holding the key", async () => {
  const { handOver, walk, take, rooms } = await crossing();
  await handOver();
  expect((await walk()).code).toBe("precondition-failed");
  expect(rooms(keeper, animal, lead)).toEqual([hall, hall, hall]);
  await take(key);
  expect((await walk()).refusal).toBeUndefined();
  expect(rooms(keeper, animal, lead, key)).toEqual([gallery, gallery, gallery, gallery]);
});

it("empty hands are checked separately for the resident and each player", async () => {
  const { world, handOver, walk, rooms } = await crossing(true);
  await world.join("bo");
  const follow = async () => {
    const instruction = { kind: "follow", personaId: PLAYERS.bo };
    expect((await world.act("ada", "visitor.stand", { instruction })).refusal).toBeUndefined();
    expect((await world.act("bo", "visitor.move", { exit: "north" })).refusal).toBeUndefined();
  };
  await follow();
  expect([world.body("bo")?.spaceId, world.body("ada")?.spaceId, ...rooms(animal)]).toEqual([
    gallery,
    hall,
    hall,
  ]);
  await handOver();
  expect((await walk()).code).toBe("precondition-failed");
  expect(rooms(keeper, animal, lead)).toEqual([hall, hall, hall]);
  expect((await world.act("bo", "visitor.move", { exit: "south" })).refusal).toBeUndefined();
  await follow();
  expect(world.body("ada")?.spaceId).toBe(gallery);
});

it("a requested resident or player can lead with a key but a follower cannot borrow it", async () => {
  const { ask, take, handOver, rooms } = await crossing();
  await handOver();
  const request = () => ask({ kind: "go", exit: "north" });
  expect((await request()).code).toBe("declined");
  await take(key);
  expect((await request()).refusal).toBeUndefined();
  expect(rooms(keeper, animal, lead, key)).toEqual([gallery, gallery, gallery, gallery]);

  const player = await crossing();
  const { world } = player;
  await world.join("bo");
  const move = () => world.act("ada", "visitor.move", { exit: "north" });
  expect((await move()).code).toBe("state-condition");
  expect((await player.hand("pickup", key)).refusal).toBeUndefined();
  expect(
    (
      await world.act("bo", "visitor.stand", {
        instruction: { kind: "follow", personaId: PLAYERS.ada },
      })
    ).refusal,
  ).toBeUndefined();
  expect((await move()).refusal).toBeUndefined();
  expect([
    world.body("ada")?.spaceId,
    world.body("bo")?.spaceId,
    ...player.rooms(animal, lead, key),
  ]).toEqual([gallery, hall, gallery, gallery, gallery]);
});
