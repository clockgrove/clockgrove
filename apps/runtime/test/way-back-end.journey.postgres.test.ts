// test-tier: 1
// test-seconds: 10
// test-claim: Directions and a move agree when the world game ends.
// test-reason: Exercises real guest requests against the running Worker and PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

const MINUTE = 60_000;
const over = { name: "Over", says: "Time is up.", result: "neither", others: "neither" };
/** A whole world that is one game, stopped once it has gone on for five minutes. */
const limited = {
  id: "limit",
  name: "Five minutes",
  about: "It stops.",
  players: { min: 1, max: 1 },
  start: { on: "world" },
  endings: [
    {
      ...over,
      id: "late",
      how: "Five minutes pass.",
      when: { is: "elapsed", ms: 5 * MINUTE },
      world: "stops",
    },
  ],
};

it("Directions and a move agree when the world game ends", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("end", true, undefined, {
    time: "play",
    modelsOff: true,
    policy: { livingOnly: true, games: [limited] },
  });
  const { token } = (await call("play_start", { entry: "one" })).value;
  const go = async (exit: string) =>
    (await call("play_act", { token, action: { kind: "go", exit } })).value.outcome;
  const backTo = "beacon.hall";
  const ask = async () => (await call("play_hint", { token, backTo })).value.hint;
  expect(await go("north")).toMatchObject({ status: "committed" });
  expect(await ask()).toEqual({ backTo, exits: ["south"], text: "south" });
  expect((await call("shared_sleep", { token, minutes: 4, key: "nap" })).value.outcome.status).toBe(
    "committed",
  );
  const refused = await go("south");
  expect(refused).toMatchObject({
    status: "refused",
    code: "world-over",
    reason: "This world's game has ended, and the world with it.",
  });
  expect(await ask()).toEqual({ backTo, exits: ["south"], text: `south (${refused.reason})` });
});
