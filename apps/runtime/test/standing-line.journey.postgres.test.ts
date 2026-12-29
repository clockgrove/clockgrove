// test-tier: 1
// test-seconds: 7
// test-claim: A line follows through a local exit and then into another place without sharing orders.
// test-reason: Guest movement, private looks and delivery between place owners run through Workers and PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("takes the whole line from the hall to the tower", async ({ onTestFinished }) => {
  const world = await (await guestWorlds(onTestFinished))("line", true, undefined, {
    behavior: {
      places: [
        { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall"] },
        { placeId: "beacon.above", spaces: ["beacon.store", "beacon.tower"] },
      ],
    },
  });
  const { call } = world;
  const tail = (await call("shared_join")).value;
  const middle = (await call("shared_join")).value;
  const head = (await call("shared_join")).value;
  for (const [who, leader] of [
    [tail, middle],
    [middle, head],
  ]) {
    const instruction = { kind: "follow", personaId: leader.personaId };
    const { value } = await call("shared_stand", { token: who.token, instruction });
    expect(value.look.standing).toEqual({ private: true, instruction });
  }
  const company = (look: { people: { id: string }[] }) => {
    expect(look.people.map(({ id }) => id).sort()).toEqual(
      [middle.personaId, tail.personaId].sort(),
    );
    expect(look).not.toHaveProperty("standing");
  };
  const walk = (await call("shared_go", { token: head.token, exit: "north" })).value;
  expect(walk.look.place.id).toBe("beacon.gallery");
  company(walk.look);
  const climb = (await call("shared_go", { token: head.token, exit: "up" })).value;
  expect(climb.outcome).toMatchObject({
    status: "committed",
    crossing: { spaceId: "beacon.store" },
  });
  const journal = journalOf(world);
  await expect
    .poll(async () => (await journal.events()).filter(({ type }) => type === "place.arrived"))
    .toHaveLength(1);
  const tower = (await call("shared_look", { token: climb.token })).value;
  expect(tower.place.id).toBe("beacon.tower");
  company(tower);
});
