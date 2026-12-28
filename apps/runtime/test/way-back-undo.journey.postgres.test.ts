// test-tier: 1
// test-seconds: 17
// test-claim: Remembers a visit after undo only for the walker.
// test-reason: Exercises real guest requests against the running Worker and PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("Remembers a visit after undo only for the walker", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("memory", true, undefined, {
    time: "play",
    modelsOff: true,
    behavior: {
      places: [
        { placeId: "below", spaces: ["beacon.gallery", "beacon.hall", "beacon.store"] },
        { placeId: "above", spaces: ["beacon.tower"] },
      ],
    },
    policy: { livingOnly: true },
  });
  const { token, invitation } = (await call("play_start")).value;
  const other = (await call("play_join", { invitation })).value.token;
  const go = async (exit: string) =>
    (await call("play_act", { token, action: { kind: "go", exit } })).value;
  expect((await go("north")).outcome.status).toBe("committed");
  const moved = await go("up");
  expect(moved.outcome.status).toBe("committed");
  for (const who of [moved.token, token])
    expect((await call("play_undo", { token: who })).value.outcome.status).toBe("committed");
  for (const [backTo, exits] of [
    ["beacon.gallery", ["north"]],
    ["beacon.tower", ["north", "up"]],
  ] as const) {
    expect((await call("play_hint", { token: other, backTo })).value.outcome.code).toBe("no-route");
    expect((await call("play_hint", { token, backTo })).value.hint).toEqual({
      backTo,
      exits,
      text: exits.join(" → "),
    });
  }
});
