// test-tier: 1
// test-seconds: 12
// test-claim: Names a held exit in exactly the refused walk’s words.
// test-reason: Exercises real guest requests against the running Worker and PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("Names a held exit in exactly the refused walk’s words", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const hammer = "beacon.hammer";
  const { call } = await start("door", true, undefined, {
    time: "play",
    modelsOff: true,
    policy: {
      livingOnly: true,
      fastenings: [
        {
          id: "door",
          kind: "lock",
          on: { spaceId: "beacon.hall", exit: "north" },
          keyId: hammer,
          withstands: 60,
          fastened: false,
        },
      ],
    },
  });
  const { token } = (await call("play_start")).value;
  const act = async (action: object) => (await call("play_act", { token, action })).value.outcome;
  for (const action of [
    { kind: "go", exit: "north" },
    { kind: "go", exit: "south" },
    { kind: "carry", act: "pickup", thingId: hammer },
    { kind: "fasten", target: "north" },
  ]) {
    expect(await act(action)).toMatchObject({ status: "committed" });
  }
  const backTo = "beacon.gallery";
  const denied = await act({ kind: "go", exit: "north" });
  expect(denied).toMatchObject({ status: "refused", code: "fastened" });
  expect(denied.reason).toContain("keyhole");
  expect((await call("play_hint", { token, backTo })).value.hint).toEqual({
    backTo,
    exits: ["north"],
    text: `north (${denied.reason})`,
  });
});
