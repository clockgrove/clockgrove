// test-tier: 1
// test-seconds: 14
// test-claim: Walks through two rooms elsewhere to another room back home.
// test-reason: Exercises real guest requests against the running Worker and PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("Walks through two rooms elsewhere to another room back home", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const hall = "beacon.hall",
    store = "beacon.store",
    tower = "beacon.tower",
    gallery = "beacon.gallery";
  const { call } = await start("travel", true, undefined, {
    time: "play",
    modelsOff: true,
    steadyWeather: true,
    behavior: {
      places: [
        { placeId: "beacon.below", spaces: [gallery, hall] },
        { placeId: "beacon.above", spaces: [store, tower] },
      ],
    },
    policy: ({ spaces }) => ({
      livingOnly: true,
      spaces: spaces.map(({ denyEntry, dark, ...room }) => {
        const [name, to] =
          room.id === hall
            ? ["north", store]
            : room.id === store
              ? ["up", tower]
              : room.id === tower
                ? ["slide", gallery]
                : ["west", hall];
        return { ...room, exits: [{ name, to }] };
      }),
    }),
  });
  let { token } = (await call("play_start", { entry: "one" })).value;
  for (const exit of ["north", "up", "slide", "west"]) {
    const result = (await call("play_act", { token, action: { kind: "go", exit } })).value;
    expect(result.outcome, JSON.stringify(result.outcome)).toMatchObject({ status: "committed" });
    token = result.token ?? token;
  }
  const ask = async (backTo: string) => (await call("play_hint", { token, backTo })).value.hint;
  expect(await ask(tower)).toEqual({ backTo: tower, exits: ["north", "up"], text: "north → up" });
  expect(await ask(gallery)).toEqual({
    backTo: gallery,
    exits: ["north", "up", "slide"],
    text: "north → up → slide",
  });
});
