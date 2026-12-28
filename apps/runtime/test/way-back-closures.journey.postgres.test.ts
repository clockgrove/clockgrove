// test-tier: 1
// test-seconds: 33
// test-claim: Names a held exit in exactly the refused walk’s words.
// test-reason: Exercises real guest requests against the running Worker and PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { desk, facts, gallery, hall, hammer } from "./living-play.js";

it("Names a held exit in exactly the refused walk’s words", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const board = "beacon.axe-01",
    build = { site: hall, interior: gallery };
  const { call } = await start("door", true, undefined, {
    time: "play",
    modelsOff: true,
    facts: [
      ...facts(board, { mass: 1000, material: "oak" }),
      ...facts(desk, { mass: 5000, material: "wood" }),
      ...facts(hammer, { mass: 3000, material: "iron" }),
    ],
    policy: {
      livingOnly: true,
      carrying: true,
      actLengths: { pickup: 0, drop: 0, move: 0, use: 0 },
      game: {
        structure: [
          { id: desk, part: "post", bears: 20000 },
          { id: board, part: "panel", restsOn: [desk], bears: 0, build },
        ],
      },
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
    { kind: "carry", act: "pickup", thingId: board },
    { kind: "carry", act: "drop", thingId: board },
    { kind: "go", exit: "north" },
    { kind: "go", exit: "south" },
    { kind: "carry", act: "pickup", thingId: hammer },
    { kind: "fasten", target: "north" },
  ]) {
    expect(await act(action)).toMatchObject({ status: "committed" });
  }
  const blocked = async (words: string) => {
    const denied = await act({ kind: "go", exit: "north" });
    expect(denied).toMatchObject({ status: "refused", code: "fastened" });
    expect(denied.reason).toContain(words);
    const hint = (await call("play_hint", { token, backTo: gallery })).value.hint;
    expect(hint).toEqual({ backTo: gallery, exits: ["north"], text: `north (${denied.reason})` });
  };
  await blocked("keyhole");
  expect(await act({ kind: "unfasten", target: "north" })).toMatchObject({ status: "committed" });
  const brace = { kind: "brace", objectId: hammer, exit: "north" };
  expect((await act(brace)).status).toBe("committed");
  await blocked("take it away first");
  expect((await call("play_undo", { token })).value.outcome.status).toBe("committed");
  const hit = { kind: "hit", toolId: hammer, targetId: desk };
  expect((await act(hit)).status).toBe("committed");
  const warning = await act(hit);
  expect(warning.reason).toContain("bring down");
  expect((await act({ ...hit, confirm: warning.confirm })).status).toBe("committed");
  await blocked("held shut");
});

it("Reports a missing span, a bar and high water on the known way back", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const tower = "beacon.tower",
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
            spaceId: gallery,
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
  const hint = (await call("play_hint", { token, backTo: gallery })).value.hint;
  expect(hint).toEqual({ backTo: gallery, exits: ["north"], text: `north (${denied.reason})` });
});
