// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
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
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, name: "Hammer", light: { flame: true, heat: true } } : item,
      ),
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
              { name: "visit", lit: true, to: "beacon.store", way: { bears: 500 } },
            ],
          };
        if (room.id === gallery)
          return {
            ...room,
            exits: [
              { name: "south", to: hall },
              {
                name: "arch",
                to: "beacon.store",
                requires: { entityId: axe, state: "held", reason: "Bring the axe." },
              },
              { name: "pass", to: "beacon.store", way: { bears: 500 } },
            ],
          };
        if (room.id === "beacon.store") {
          const { denyEntry: _, ...open } = room;
          return { ...open, exits: [{ name: "west", to: hall }] };
        }
        return room;
      }),
    }),
  });
  const { token, personaId } = (await call("play_join")).value;
  const act = async (action: object) => (await call("play_act", { token, action })).value.outcome;
  const go = (exit: string) => act({ kind: "go", exit });
  const ask = async () => (await call("play_hint", { token, backTo: gallery })).value.hint;
  for (const exit of ["plank", "pass", "west"])
    expect(await go(exit)).toMatchObject({ status: "committed" });
  expect(await act({ kind: "carry", act: "pickup", thingId: hammer })).toMatchObject({
    status: "committed",
  });
  const plank = "Plank would not bear all you carry. You could put down Hammer first.";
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
  const backTo = "beacon.store";
  const store = async () => (await call("play_hint", { token, backTo })).value.hint;
  expect(await store()).toEqual({
    backTo,
    exits: ["plank", "arch"],
    text: `plank (${plank}) → arch (Bring the axe.)`,
  });
  for (const exit of ["stairs", "slide"])
    expect(await go(exit)).toMatchObject({ status: "committed" });
  const visit = "Visit would not bear all you carry. You could stay where you are.";
  expect(await store()).toEqual({
    backTo,
    exits: ["stairs", "visit"],
    text: `stairs → visit (${visit})`,
  });
  expect(await go("stairs")).toMatchObject({ status: "committed" });
  expect(await go("visit")).toMatchObject({ status: "refused", reason: visit });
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
  for (const exit of ["stairs", "path", "south"])
    expect(await go(exit)).toMatchObject({ status: "committed" });
  const helper = (await call("play_join")).value;
  expect(await act({ kind: "steady", exit: "rope", personId: helper.personaId })).toMatchObject({
    status: "committed",
  });
  const action = { kind: "accept", help: "steady", exit: "rope", personId: personaId };
  expect((await call("play_act", { token: helper.token, action })).value.outcome).toMatchObject({
    status: "committed",
  });
  expect(await ask()).toEqual({ backTo: gallery, exits: ["rope"], text: "rope" });
  expect(await go("rope")).toMatchObject({ status: "committed" });
});

it("weighs a shared load at the exit later in the route", async ({ onTestFinished }) => {
  const chest = "beacon.chest",
    backTo = "beacon.tower";
  const { call } = await (await guestWorlds(onTestFinished))("bearers", true, undefined, {
    policy: ({ spaces, mobility }) => ({
      carrying: true,
      mobility: {
        ...mobility,
        archetypes: mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      },
      spaces: spaces.map((room) =>
        room.id === "beacon.gallery"
          ? {
              ...room,
              exits: room.exits.map((exit) =>
                exit.name === "up" ? { ...exit, way: { bears: 15000 } } : exit,
              ),
            }
          : room,
      ),
    }),
    facts: [
      { subject: chest, fact: "mass", value: 20000 },
      { subject: chest, fact: "people", value: 2 },
      { subject: chest, fact: "size", value: "two-person" },
    ],
  });
  const ada = (await call("play_join")).value;
  const bo = (await call("play_join")).value;
  const { token } = ada;
  const go = async (exit: string) =>
    (await call("play_act", { token, action: { kind: "go", exit } })).value.outcome;
  for (const exit of ["north", "up", "down", "south"])
    expect(await go(exit)).toMatchObject({ status: "committed" });
  const lift = async (who: string, action: object) =>
    (await call("play_act", { token: who, action })).value.outcome;
  expect(
    await lift(token, { kind: "lift", objectId: chest, personId: bo.personaId }),
  ).toMatchObject({ status: "committed" });
  expect(
    await lift(bo.token, {
      kind: "accept",
      help: "lift",
      objectId: chest,
      personId: ada.personaId,
    }),
  ).toMatchObject({ status: "committed" });
  const reason =
    "Up would not bear all you carry. You could let go of what you carry together first.";
  expect((await call("play_hint", { token, backTo })).value.hint).toEqual({
    backTo,
    exits: ["north", "up"],
    text: `north → up (${reason})`,
  });
  expect(await go("north")).toMatchObject({ status: "committed" });
  expect(await go("up")).toMatchObject({ status: "refused", reason });
});
