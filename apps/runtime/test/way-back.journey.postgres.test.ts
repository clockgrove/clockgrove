// test-tier: 0
// test-seconds: 7
// test-claim: A guest gets the fewest exits back through their own visited places, without moving.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("gives the shortest way back on this visitor's map", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("directions", true, undefined, {
    policy: ({ spaces }) => ({
      spaces: spaces.map((room) =>
        room.id === "beacon.tower"
          ? { ...room, exits: [...room.exits, { name: "slide", to: "beacon.hall" }] }
          : room,
      ),
    }),
  });
  const { token } = (await call("play_join")).value;
  const other = (await call("play_join")).value.token;
  const ask = async (backTo: string, who = token) => {
    const result = await call("play_hint", { token: who, backTo });
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const go = async (exit: string) => {
    const result = await call("play_act", { token, action: { kind: "go", exit } });
    expect(result.value.outcome).toMatchObject({ status: "committed" });
  };
  await go("north");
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
  const unknown = (await ask("missing", other)).outcome;
  expect(unknown).toMatchObject({ status: "refused", code: "no-route" });
  expect((await ask("beacon.tower", other)).outcome).toEqual(unknown);
});
