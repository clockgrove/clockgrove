// test-tier: 1
// test-seconds: 8
// test-claim: Answers immediately after walking on a running clock.
// test-reason: Exercises real guest requests against the running Worker and PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("Answers immediately after walking on a running clock", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("walk", true, undefined, {
    time: "either",
    modelsOff: true,
    policy: { livingOnly: true, actLengths: { move: 120000 } },
  });
  const { token } = (await call("play_start", { time: "own", entry: "one" })).value;
  const go = async (exit: string) =>
    (await call("play_act", { token, action: { kind: "go", exit } })).value.outcome;
  const backTo = "beacon.hall";
  const ask = async () => (await call("play_hint", { token, backTo })).value.hint;
  expect(await go("north")).toMatchObject({ status: "committed" });
  expect(await ask()).toEqual({ backTo, exits: ["south"], text: "south" });
  expect((await call("play_look", { token })).value.look.place.id).toBe("beacon.gallery");
});
