// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7
// test-claim: A guest gets the fewest exits back through their own visited places, without moving.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("gives the shortest way back on this visitor's map", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("directions", true, undefined, {
    refereeScript: {
      "Fly away.": { kind: "none" },
      "Return to the Lighthouse hall.": { kind: "act", act: { kind: "move", exit: "south" } },
    },
    policy: ({ spaces }) => ({
      // The store comes first and also leads to the tower. Only the other guest visits it.
      spaces: spaces.map(({ denyEntry, ...room }) => {
        if (room.id === "beacon.store")
          return { ...room, exits: [{ name: "ladder", to: "beacon.tower" }] };
        if (room.id === "beacon.hall")
          return {
            ...room,
            exits: [
              { name: "east", to: "beacon.store" },
              { name: "north", to: "beacon.gallery" },
            ],
          };
        if (room.id === "beacon.gallery")
          return {
            ...room,
            dark: true,
            exits: room.exits.map((exit) => (exit.name === "up" ? { ...exit, lit: true } : exit)),
          };
        if (room.id === "beacon.tower")
          return { ...room, exits: [...room.exits, { name: "slide", to: "beacon.hall" }] };
        return { ...room, ...(denyEntry !== undefined && { denyEntry }) };
      }),
    }),
  });
  const { token } = (await call("play_join")).value;
  const other = (await call("play_join")).value.token;
  const ask = async (backTo: string, who = token) => {
    const result = await call("play_hint", { token: who, backTo });
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const go = async (exit: string, who = token) => {
    const result = await call("play_act", { token: who, action: { kind: "go", exit } });
    expect(result.value.outcome).toMatchObject({ status: "committed" });
  };
  const look = async () => (await call("play_look", { token })).value.look;
  await go("east", other);
  expect((await look()).moves).toBe(0);
  await go("north");
  expect(await look()).toMatchObject({ light: "dark", moves: 1 });
  // In darkness the reverse of the passage just taken is remembered.
  expect((await ask("beacon.hall")).hint).toMatchObject({ exits: ["south"] });
  await go("up");
  // The first exit leads down and then south. The slide takes just one move.
  expect((await ask("beacon.hall")).hint).toEqual({
    backTo: "beacon.hall",
    exits: ["slide"],
    text: "slide",
  });
  expect((await ask("beacon.tower")).hint.exits).toEqual([]);
  await go("slide");
  expect((await ask("beacon.tower")).hint).toEqual({
    backTo: "beacon.tower",
    exits: ["north", "up"],
    text: "north → up",
  });
  await go("north");
  expect(await look()).toMatchObject({
    light: "dark",
    moves: 4,
    exits: [
      { id: "south", name: "Lighthouse hall", to: "beacon.hall" },
      { id: "up", name: "Lantern room", to: "beacon.tower" },
    ],
  });
  const attempt = async (words: string) => (await call("play_act", { token, words })).value.outcome;
  expect((await attempt("Fly away.")).reason).toContain(
    "take the way called south, to Lighthouse hall",
  );
  expect(await attempt("Return to the Lighthouse hall.")).toMatchObject({ status: "committed" });
  expect((await look()).place.id).toBe("beacon.hall");
  await go("north");
  await go("Lantern room");
  expect((await look()).place.id).toBe("beacon.tower");
  const unknown = (await ask("missing", other)).outcome;
  expect(unknown).toMatchObject({ status: "refused", code: "no-route" });
  expect((await ask("beacon.tower", other)).outcome).toEqual(unknown);
});
