// test-tier: 0
// test-seconds: 10
// test-claim: Directions avoid all six blocked crossings and quote a refused move when no detour works.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("weighs known ways against the guest's actual moves", async ({ onTestFinished }) => {
  const hammer = "beacon.hammer",
    axe = "beacon.axe-01";
  const hall = "beacon.hall",
    gallery = "beacon.gallery",
    tower = "beacon.tower";
  const { call } = await (await guestWorlds(onTestFinished))("ways", true, undefined, {
    facts: [{ subject: hammer, fact: "mass", value: 1000 }],
    policy: ({ spaces, entities }) => ({
      carrying: true,
      entities: entities.map((item) => (item.id === hammer ? { ...item, name: "Hammer" } : item)),
      spaces: spaces.map((room) => {
        if (room.id === hall)
          return {
            ...room,
            exits: [
              { name: "plank", to: gallery, way: { bears: 500 } },
              { name: "wall", to: gallery, way: { high: true } },
              { name: "rope", to: gallery, way: { steady: true } },
              {
                name: "gate",
                to: gallery,
                requires: { entityId: "beacon.chest", state: "held", reason: "Bring the chest." },
              },
              {
                name: "door",
                to: gallery,
                requires: { entityId: "beacon.chest", state: "opened", reason: "Open the chest." },
              },
              {
                name: "tunnel",
                to: gallery,
                requires: { entityId: hammer, state: "burning", reason: "Carry a flame." },
              },
              { name: "stairs", to: tower },
            ],
          };
        if (room.id === tower)
          return {
            ...room,
            dark: true,
            exits: [
              { name: "unseen", to: gallery },
              {
                lit: true,
                name: "path",
                to: gallery,
                requires: { entityId: axe, state: "held", reason: "Bring the axe." },
              },
              { name: "slide", lit: true, to: hall },
            ],
          };
        if (room.id === gallery) return { ...room, exits: [{ name: "south", to: hall }] };
        return room;
      }),
    }),
  });
  const { token } = (await call("play_join")).value;
  const act = async (action: object) => (await call("play_act", { token, action })).value.outcome;
  const go = (exit: string) => act({ kind: "go", exit });
  const ask = async () => (await call("play_hint", { token, backTo: gallery })).value.hint;
  for (const exit of ["plank", "south", "stairs", "slide"])
    expect(await go(exit)).toMatchObject({ status: "committed" });
  expect(await act({ kind: "carry", act: "pickup", thingId: hammer })).toMatchObject({
    status: "committed",
  });
  const plank = "Plank would not bear all you carry. You could put down the hammer first.";
  for (const [exit, reason] of Object.entries({
    plank,
    wall: "The way wall is out of your reach alone. You could ask someone here for a leg up.",
    rope: "The way rope will not hold still for one. You could ask someone here to steady it.",
    gate: "Bring the chest.",
    door: "Open the chest.",
    tunnel: "Carry a flame.",
  }))
    expect(await go(exit)).toMatchObject({ status: "refused", reason });
  expect(await ask()).toEqual({ backTo: gallery, exits: ["plank"], text: `plank (${plank})` });
  expect(await go("stairs")).toMatchObject({ status: "committed" });
  expect(await ask()).toEqual({ backTo: gallery, exits: ["path"], text: "path (Bring the axe.)" });
  expect(await go("path")).toMatchObject({ status: "refused", reason: "Bring the axe." });
  expect(await go("slide")).toMatchObject({ status: "committed" });
  expect(await act({ kind: "carry", act: "pickup", thingId: axe })).toMatchObject({
    status: "committed",
  });
  expect(await ask()).toEqual({
    backTo: gallery,
    exits: ["stairs", "path"],
    text: "stairs → path",
  });
  for (const exit of ["stairs", "path"])
    expect(await go(exit)).toMatchObject({ status: "committed" });
});
