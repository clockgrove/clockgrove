// test-tier: 1
// test-seconds: 8
// test-claim: Remembers a visit after undo only for the walker.
// test-reason: Exercises real guest requests against the running Worker and PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("Remembers a visit after undo only for the walker", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("memory", true, undefined, {
    time: "play",
    modelsOff: true,
    policy: { livingOnly: true },
  });
  const { token, invitation } = (await call("play_start")).value;
  const other = (await call("play_join", { invitation })).value.token;
  const backTo = "beacon.gallery";
  expect(
    (await call("play_act", { token, action: { kind: "go", exit: "north" } })).value.outcome.status,
  ).toBe("committed");
  expect((await call("play_undo", { token })).value.outcome.status).toBe("committed");
  expect((await call("play_hint", { token: other, backTo })).value.outcome.code).toBe("no-route");
  expect((await call("play_hint", { token, backTo })).value.hint).toEqual({
    backTo,
    exits: ["north"],
    text: "north",
  });
});
