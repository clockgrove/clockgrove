// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: Living visitors need local consent and free hands for marked ways. Their acts replay,
//   residents give authored answers and an ordinary crossing records just its transition.
import { placeBody, visitorsOf } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { replayVisitorEvent } from "../src/index.js";
import { living, PLAYERS, type Player, type Policy } from "./living-lighthouse.js";

const keeper = "beacon.master";
const line = "My wrists won't take the strain.";
async function yard(manner: object = {}, separate = false) {
  const world = await living(
    (policy: Policy) => ({
      ...policy,
      spaces: policy.spaces.map(({ denyEntry: _, ...space }) =>
        space.id !== "beacon.hall"
          ? space
          : {
              ...space,
              exits: [
                ...space.exits,
                { name: "wall", to: "beacon.gallery", way: { high: true } },
                { name: "gate", to: "beacon.gallery", way: { steady: true } },
                { name: "rope", to: "beacon.gallery", way: { steady: true } },
              ],
            },
      ),
      entities: policy.entities.map((entity) =>
        entity.id === keeper ? { ...entity, manner } : entity,
      ),
      carrying: true,
      mobility: {
        ...policy.mobility!,
        archetypes: policy.mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      },
    }),
    [{ subject: "beacon.chest", fact: "size", value: "two-person", status: "confirmed" }],
  );
  if (separate) world.separate("beacon.gallery");
  await world.join("ada");
  await world.join("bo");
  const act = (who: Player, action: object) => world.act(who, "visitor.commons", { action });
  const go = (exit: string, who: Player = "ada") => world.act(who, "visitor.move", { exit });
  const ask = (kind: string, exit: string, personId: string = PLAYERS.bo) =>
    act("ada", { kind, exit, personId });
  const answer = (help: string, exit: string, kind = "accept") =>
    act("bo", { kind, exit, help, personId: PLAYERS.ada });
  return { world, act, go, ask, answer };
}
it("refuses alone with the help each way needs", async () => {
  const { go, world } = await yard();
  expect((await go("wall")).refusal).toMatchObject({
    code: "out-of-reach",
    reason: "The way wall is out of your reach alone. You could ask someone here for a leg up.",
  });
  expect((await go("rope")).refusal).toMatchObject({
    code: "unsteady",
    reason: "The way rope will not hold still for one. You could ask someone here to steady it.",
  });
  expect(world.body("ada")?.spaceId).toBe("beacon.hall");
});
it("supports crossings only with consent, for one leg up or while a helper stays", async () => {
  const { ask, answer, go, world } = await yard({ heeds: ["hold", "leg-up", "steady"] });
  expect((await ask("leg-up", "wall")).types).toEqual(["visitor.commons"]);
  expect((await go("wall")).code).toBe("out-of-reach");
  expect((await answer("steady", "rope")).code).toBe("not-asked");
  await answer("leg-up", "wall", "decline");
  expect((await answer("leg-up", "wall")).code).toBe("not-asked");
  await ask("leg-up", "wall");
  expect((await answer("leg-up", "wall")).types).toEqual(["visitor.commons"]);
  expect(await go("wall")).toMatchObject({ code: undefined, types: ["VisitorTransition"] });
  expect(world.body("bo")?.spaceId).toBe("beacon.hall");
  await go("south");
  expect((await go("wall")).code).toBe("out-of-reach");
  expect((await ask("leg-up", "wall", keeper)).types).toEqual(["visitor.commons"]);
  expect((await go("wall")).types).toEqual(["VisitorTransition"]);
  await go("south");
  expect((await ask("hold-open", "rope", keeper)).types).toEqual(["visitor.commons"]);
  for (let i = 0; i < 2; i++) {
    expect((await go("rope")).types).toEqual(["VisitorTransition"]);
    await go("south");
  }
  expect((await ask("leg-up", "wall", keeper)).code).toBe("cannot-help");
});
it("spends a leg up even when another body of the asker stays", async () => {
  const { world, ask, answer, go } = await yard();
  await ask("leg-up", "wall");
  await answer("leg-up", "wall");
  expect(world.state().waySupport).toMatchObject([{ agreed: true, help: "leg-up" }]);
  const ada = world.body("ada")!;
  const second = { ...world.body("bo")!, personaId: ada.personaId };
  const together = placeBody(
    world.state(),
    second,
    { kind: "joined", spaceId: ada.spaceId! },
    second.placedBy,
  );
  const crossing = await go("wall");
  expect(crossing.types).toEqual(["VisitorTransition"]);
  const after = replayVisitorEvent(together, crossing.events[0]!);
  expect(visitorsOf(after).body(ada)?.spaceId).toBe("beacon.gallery");
  expect(visitorsOf(after).body(second)?.spaceId).toBe("beacon.hall");
  expect(after.waySupport).toBeUndefined();
});
it("keeps a steady hand on the exit used to depart for another place", async () => {
  const { world, ask, answer, go } = await yard({}, true);
  await ask("steady", "rope");
  await answer("steady", "rope");
  expect((await go("rope")).code).toBeUndefined();
  expect(world.body("ada")?.spaceId).toBeNull();
  expect(world.state().waySupport).toMatchObject([{ agreed: true, exit: "rope", by: PLAYERS.ada }]);
});
it("supports crossings with a separate leg up for a resident bearer", async () => {
  const { world, go, act, ask, answer } = await yard({ heeds: ["lift"] });
  await world.join("cal");
  expect(
    (await act("ada", { kind: "lift", objectId: "beacon.chest", personId: keeper })).types,
  ).toContain("lift.raised");
  await ask("leg-up", "wall");
  await answer("leg-up", "wall");
  expect((await go("wall")).code).toBe("out-of-reach");
  expect((await ask("leg-up", "wall", PLAYERS.cal)).types).toEqual(["visitor.commons"]);
  expect((await go("wall")).code).toBe("out-of-reach");
  await act("cal", { kind: "accept", personId: PLAYERS.ada, exit: "wall", help: "leg-up" });
  expect((await go("wall")).types).toEqual([
    "needs.changed",
    "wellbeing.integrated",
    "lift.carried",
  ]);
  expect(world.thing(keeper)?.spaceId).toBe("beacon.gallery");
  expect(world.thing("beacon.chest")?.spaceId).toBe("beacon.gallery");
  expect(world.state().waySupport).toBeUndefined();
});
it("resident answers use the author's line for every declared refusal including lifts", async () => {
  const { ask, act } = await yard({
    declines: { help: ["lift", "steady", "leg-up", "hold"], line },
  });
  for (const result of [
    await ask("steady", "rope", keeper),
    await ask("hold-open", "rope", keeper),
    await ask("leg-up", "wall", keeper),
    await act("ada", { kind: "lift", objectId: "beacon.chest", personId: keeper }),
  ])
    expect(result.refusal).toMatchObject({ code: "declined", reason: line });
  const ordinary = await yard();
  expect((await ordinary.ask("leg-up", "wall", keeper)).refusal).toMatchObject({
    code: "declined",
    reason: "The keeper will not do that when asked.",
  });
});
it("letting go ends the named support and leaving cannot revive it", async () => {
  const { ask, answer, go, act, world } = await yard();
  await ask("steady", "rope");
  await answer("steady", "rope");
  expect(world.state().waySupport).toEqual([
    {
      by: PLAYERS.ada,
      helper: { kind: "persona", personaId: PLAYERS.bo },
      exit: "rope",
      spaceId: "beacon.hall",
      help: "steady",
      agreed: true,
    },
  ]);
  await ask("hold-open", "gate");
  expect((await answer("hold-open", "gate")).types).toEqual(["visitor.commons"]);
  expect(
    (
      await world.act("bo", "visitor.mobility", {
        action: { kind: "pickup", objectId: "beacon.hammer" },
      })
    ).code,
  ).toBe("too-much");
  expect((await go("rope", "bo")).code).toBe("unsteady");
  expect((await act("bo", { kind: "let-go" })).types).toEqual(["visitor.commons"]);
  expect((await go("gate")).code).toBe("unsteady");
  expect((await go("rope")).code).toBe("unsteady");
  await ask("steady", "rope");
  await answer("steady", "rope");
  await go("north", "bo");
  await go("south", "bo");
  expect((await go("rope")).code).toBe("unsteady");
});
it("undeclared ways keep the ordinary crossing and journal", async () => {
  const world = await living((policy) => policy);
  await world.join("ada");
  const result = await world.act("ada", "visitor.move", { exit: "north" });
  expect(result.types).toEqual(["VisitorTransition"]);
  expect(result.events[0]?.payload).toEqual({
    kind: "moved",
    exit: "north",
    fromSpaceId: "beacon.hall",
    spaceId: "beacon.gallery",
    departures: ["beacon.master"],
    arrivalWay: "south",
    arrivals: ["beacon.pilot"],
    places: [
      {
        spaceId: "beacon.hall",
        name: "Lighthouse hall",
        light: "daylight",
        exits: [
          { name: "north", to: "beacon.gallery" },
          { name: "east", to: "beacon.store" },
        ],
      },
      {
        spaceId: "beacon.gallery",
        name: "Chart gallery",
        light: "daylight",
        exits: [
          { name: "south", to: "beacon.hall" },
          { name: "up", to: "beacon.tower" },
        ],
      },
    ],
  });
  expect(world.body("ada")?.spaceId).toBe("beacon.gallery");
  expect(world.state()).not.toHaveProperty("waySupport");
});
