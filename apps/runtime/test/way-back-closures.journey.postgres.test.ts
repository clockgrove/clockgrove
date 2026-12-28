// test-tier: 1
// test-seconds: 33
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
    facts: [
      { subject: hammer, fact: "mass", value: 1000 },
      { subject: hammer, fact: "material", value: "iron" },
    ],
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

  expect(await act({ kind: "unfasten", target: "north" })).toMatchObject({ status: "committed" });
  expect(await act({ kind: "brace", objectId: hammer, exit: "north" })).toMatchObject({
    status: "committed",
  });
  const braced = await act({ kind: "go", exit: "north" });
  expect(braced).toMatchObject({ status: "refused", code: "fastened" });
  expect(braced.reason).toContain("take it away first");
  expect((await call("play_hint", { token, backTo })).value.hint).toEqual({
    backTo,
    exits: ["north"],
    text: `north (${braced.reason})`,
  });
});

it("Reports a missing span, a bar and high water on the known way back", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const hall = "beacon.hall",
    gallery = "beacon.gallery",
    tower = "beacon.tower",
    store = "beacon.store";
  const { call } = await start("obstacles", true, undefined, {
    time: "play",
    modelsOff: true,
    steadyWeather: true,
    policy: ({ spaces }) => ({
      livingOnly: true,
      carrying: true,
      actLengths: { move: 0 },
      spaces: spaces.map(({ denyEntry, dark, ...room }) => ({
        ...room,
        exits:
          room.id === hall
            ? [{ name: "north", to: gallery }]
            : room.id === gallery
              ? [{ name: "up", to: tower }]
              : room.id === tower
                ? [
                    { name: "bridge", to: hall, way: { gapMm: 1000 } },
                    { name: "slide", to: store },
                  ]
                : [
                    { name: "gate", to: gallery },
                    { name: "ford", to: hall },
                  ],
      })),
      fastenings: [
        { id: "bar", kind: "bar", on: { spaceId: store, exit: "gate" }, withstands: 50 },
      ],
      waters: [
        {
          spaceId: store,
          levels: ["Dry.", "Ankle deep.", "Overhead."],
          deepAt: 2,
          every: 2,
          driver: "rain",
          level: 2,
          closes: [{ exit: "ford", above: 1 }],
        },
      ],
    }),
  });
  const { token } = (await call("play_start")).value;
  const go = async (exit: string) =>
    (await call("play_act", { token, action: { kind: "go", exit } })).value.outcome;
  const blocked = async (exit: string, backTo: string, words: string) => {
    const hint = (await call("play_hint", { token, backTo })).value.hint;
    const denied = await go(exit);
    expect(denied).toMatchObject({ status: "refused", code: "fastened" });
    expect(denied.reason).toContain(words);
    expect(hint).toEqual({ backTo, exits: [exit], text: `${exit} (${denied.reason})` });
  };
  for (const exit of ["north", "up"]) expect(await go(exit)).toMatchObject({ status: "committed" });
  await blocked("bridge", hall, "held shut");
  expect(await go("slide")).toMatchObject({ status: "committed" });
  await blocked("gate", gallery, "a bar");
  await blocked("ford", hall, "held shut");
});

it("Reports the actual closing hours refusal", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const backTo = "beacon.gallery";
  const { call } = await start("hours", true, undefined, {
    time: "play",
    modelsOff: true,
    steadyWeather: true,
    policy: ({ spaces }) => ({
      livingOnly: true,
      spaces: spaces.map((s) => ({
        ...s,
        exits: s.id === "beacon.store" ? [] : s.exits.filter((e) => e.to !== "beacon.store"),
      })),
      commons: {
        builderRoles: ["world-member"],
        residentRoles: ["world-member"],
        lots: ["beacon.store"],
        claimable: [],
        materials: [],
        recipes: [],
        quorum: 2,
        settings: [
          {
            id: "hours",
            name: "Hours",
            spaceId: backTo,
            initial: "day",
            dayLengthMs: 86400000,
            closedReason: "The gallery is closed until dawn.",
            options: ["day", "night"].map((id) => ({
              id,
              label: id,
              opensAtMs: 0,
              closesAtMs: 120000,
            })),
          },
        ],
      },
    }),
  });
  const { token } = (await call("play_start")).value;
  const go = async (exit: string) =>
    (await call("play_act", { token, action: { kind: "go", exit } })).value.outcome;
  for (const exit of ["north", "south"])
    expect(await go(exit)).toMatchObject({ status: "committed" });
  const denied = await go("north");
  expect(denied).toMatchObject({
    status: "refused",
    code: "entry-denied",
    reason: "The gallery is closed until dawn.",
  });
  expect((await call("play_hint", { token, backTo })).value.hint).toEqual({
    backTo,
    exits: ["north"],
    text: `north (${denied.reason})`,
  });
});
