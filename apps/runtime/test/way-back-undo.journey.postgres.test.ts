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

it("Reports darkness on an undone passage only to its walker", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const backTo = "beacon.hall";
  const gallery = "beacon.gallery";
  const { call } = await start("passage", true, undefined, {
    time: "play",
    modelsOff: true,
    policy: ({ spaces }) => ({
      livingOnly: true,
      spaces: spaces.map(({ denyEntry, dark, ...room }) => {
        if (room.id === backTo)
          return {
            ...room,
            exits: [
              { name: "north", to: gallery },
              { name: "east", to: "beacon.store" },
            ],
          };
        if (room.id === "beacon.store") return { ...room, exits: [{ name: "slide", to: gallery }] };
        if (room.id === gallery)
          return { ...room, dark: true, exits: [{ name: "south", to: backTo }] };
        return room;
      }),
    }),
  });
  const { token, invitation } = (await call("play_start")).value;
  const other = (await call("play_join", { invitation })).value.token;
  const go = async (who: string, exit: string) => {
    const { value } = await call("play_act", { token: who, action: { kind: "go", exit } });
    expect(value.outcome).toMatchObject({ status: "committed" });
  };
  await go(token, "north");
  expect((await call("play_undo", { token })).value.outcome.status).toBe("committed");
  for (const who of [token, other]) {
    await go(who, "east");
    await go(who, "slide");
    expect((await call("play_look", { token: who })).value.look.light).toBe("dark");
  }
  expect((await call("play_hint", { token: other, backTo })).value.outcome.code).toBe("no-route");
  const hint = (await call("play_hint", { token, backTo })).value.hint;
  const action = { kind: "go", exit: "south" };
  const { outcome } = (await call("play_act", { token, action })).value;
  expect(outcome).toMatchObject({
    status: "refused",
    code: "too-dark",
    reason: "It is too dark to find that way.",
  });
  expect(hint).toEqual({ backTo, exits: ["south"], text: `south (${outcome.reason})` });
});
