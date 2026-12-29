// test-tier: 1
// test-seconds: 56
// test-claim: Living walkthroughs settle event goals, operate fastenings and distinguish a stranded player from one who can get help.
// test-reason: Two guest rosters and their separate game and fastening histories need a served world and PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

const hammer = "beacon.hammer";
const hall = "beacon.hall";
const tower = "beacon.tower";
const closed = "No way remains.";
function game(id: string, when: object, players = 1) {
  return {
    id,
    name: id,
    about: "Find a way.",
    players: { min: players, max: players },
    start: { on: "players" },
    endings: [{ id: "done", name: "Done", how: "Finish.", says: "Done.", when, result: "win" }],
    walkthroughHints: { unwinnable: closed },
    hintFallback: "Try again later.",
  };
}

it("settles sensed, acted, dropped and earned goals on the caller's own acts", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("events", true, undefined, {
    modelsOff: true,
    time: "play",
    stacks: { hammer: ["nail", 2] },
    policy: (p) => ({
      notebook: true,
      standingSounds: [
        {
          id: "hum",
          spaceId: hall,
          radius: 1,
          silentWhenBurningIn: [hall],
          description: "A low hum.",
          stopped: "Quiet.",
          returned: "Humming.",
        },
      ],
      entities: p.entities.map((e) =>
        e.id === "beacon.axe-01"
          ? { ...e, discoverBy: "touch" }
          : e.id === hammer
            ? { ...e, light: true }
            : e,
      ),
      games: [
        {
          ...game("trace", { is: "earned", point: "left" }),
          score: {
            name: "Traces",
            points: [
              {
                id: "left",
                worth: 1,
                when: {
                  is: "all",
                  of: [
                    { is: "dropped", thing: hammer, space: hall },
                    { is: "acted", act: "drop", thing: hammer },
                  ],
                },
              },
            ],
          },
        },
        game("quiet", { is: "sound-stopped", sound: "hum" }),
        game("sound", { is: "sensed", sound: "hum" }),
        game("count", { is: "amount", thing: hammer, atMost: 1 }),
        {
          ...game("record", { is: "account-held" }),
          question: [{ ask: "Who arrived first?", event: "joined", answer: "person" }],
        },
        game("discover", {
          is: "all",
          of: [
            { is: "sensed", thing: "beacon.axe-01" },
            { is: "not", of: { is: "thing-state", thing: hammer, state: "gone" } },
          ],
        }),
      ],
    }),
  });
  for (const [id, text] of [
    ["record", "Answer the question with evidence from your notebook."],
    ["trace", "Pick up Hammer."],
    ["sound", "Listen here."],
    ["quiet", "Light Hammer."],
    ["count", "Single one out from Hammer, to stand apart as an individual."],
    ["discover", "Feel around here."],
  ]) {
    const { token } = (await call("play_join")).value;
    const began = await call("play_act", { token, action: { kind: "game-start", game: id } });
    expect(began.value.outcome, began.text).toMatchObject({ status: "committed" });
    const reply = await call("play_hint", { token, level: "answer" });
    expect.soft(reply.value.hint?.text, reply.text).toBe(text);
  }
});

it("opens a latch and distinguishes a dead end from help outside the game", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("ways", true, undefined, {
    modelsOff: true,
    time: "play",
    policy: (p) => ({
      games: [game("race", { is: "player-in", space: tower }, 2)],
      fastenings: [
        { id: "gate", kind: "latch", on: { spaceId: hall, exit: "north" }, withstands: 60 },
      ],
      spaces: p.spaces.map(({ denyEntry, ...room }) => ({
        ...room,
        exits:
          room.id === hall
            ? [
                { name: "north", to: tower },
                { name: "down", to: "beacon.store" },
                { name: "east", to: "beacon.gallery" },
              ]
            : room.id === "beacon.gallery"
              ? [
                  { name: "rope", to: tower, way: { steady: true } },
                  { name: "down", to: "beacon.store" },
                ]
              : room.id === tower
                ? [{ name: "back", to: "beacon.gallery" }]
                : [],
      })),
    }),
  });
  const join = async (name: string) => (await call("play_join", { name })).value;
  const a = await join("Ada"),
    b = await join("Bo"),
    friend = await join("Cy");
  const act = async (token: string, action: object) => {
    const r = await call("play_act", { token, action });
    expect(r.value.outcome, r.text).toMatchObject({ status: "committed" });
  };
  await act(a.token, { kind: "game-start", game: "race" });
  await act(a.token, { kind: "game-invite", gameId: "game-1", personaId: b.personaId });
  await act(b.token, { kind: "game-join", gameId: "game-1" });
  async function hint(token: string) {
    const r = await call("play_hint", { token, level: "answer" });
    return r.value.hint?.text ?? r.text;
  }
  expect.soft(await hint(a.token)).toBe("Unfasten the way north.");
  await act(a.token, { kind: "go", exit: "down" });
  expect.soft(await hint(a.token)).toBe(closed);
  await act(b.token, { kind: "go", exit: "east" });
  await act(friend.token, { kind: "go", exit: "east" });
  expect(await hint(b.token)).toBe("Ask Cy to steady the way at rope.");
});

it("plays a private piece and works out a sealed choice", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("table", true, undefined, {
    modelsOff: true,
    time: "play",
    policy: {
      holdings: [
        {
          id: "deck",
          stream: "weather",
          game: "cards",
          deal: 1,
          outside: "count",
          pieces: [
            { id: "red", name: "Ruby" },
            { id: "blue", name: "Pearl" },
          ],
          piles: [{ id: "home", face: "up" }],
        },
      ],
      games: [
        {
          ...game("cards", {
            is: "any",
            of: ["red", "blue"].map((piece) => ({ is: "player-laid", piece, pile: "home" })),
          }),
          turns: {
            pieces: ["red", "blue"],
            acts: ["lay"],
            leaveOnExit: false,
            phases: [{ id: "deal", rule: "ordered", end: { count: 1 } }],
          },
        },
        {
          ...game("pick", { is: "chosen", phase: "night", option: "red" }),
          turns: {
            acts: ["move"],
            pieces: [hammer],
            leaveOnExit: false,
            phases: [
              {
                id: "night",
                rule: "sealed",
                from: "everyone",
                conflicts: "none",
                missing: "hold",
                lengthMs: 200000,
                advance: false,
                choose: {
                  by: "pick",
                  options: [
                    { id: "red", name: "Ruby" },
                    { id: "blue", name: "Pearl" },
                  ],
                },
              },
            ],
          },
        },
      ],
    },
  });
  for (const id of ["cards", "pick"]) {
    const { token } = (await call("play_join")).value;
    const r = await call("play_act", { token, action: { kind: "game-start", game: id } });
    expect(r.value.outcome, r.text).toMatchObject({ status: "committed" });
    const hint = await call("play_hint", { token, level: "answer" });
    expect
      .soft(hint.value.hint?.text)
      .toBe(
        id === "cards"
          ? "Lay " + r.value.look.holding.pieces[0].name + " on home."
          : "Choose Ruby in secret in pick.",
      );
  }
});

it("uses the living menu for force, bar, brace, leg up, shared lift and gift", async ({
  onTestFinished,
}) => {
  const chest = "beacon.chest";
  const acts = ["force", "bar", "brace", "leg-up", "lift", "give"];
  const { call } = await (await guestWorlds(onTestFinished))("acts", true, undefined, {
    refereeScript: Object.fromEntries(
      [
        "Force the way north.",
        "Bar Chest with Chair.",
        "Ask Bo to give you a leg up at wall.",
        "Ask Bo to lift Chest with you.",
        "Brace the way north with Hammer.",
        "Give Hammer to Bo.",
      ].map((text) => [text, { kind: "act" as const, act: {}, answers: { first: "no" } }]),
    ),
    time: "play",
    facts: [
      { subject: "beacon.chair", fact: "mass", value: 5000 },
      { subject: "beacon.chair", fact: "material", value: "oak" },
      { subject: "beacon.chair", fact: "size", value: "armful" },
      { subject: chest, fact: "mass", value: 20000 },
      { subject: chest, fact: "people", value: 2 },
      { subject: chest, fact: "size", value: "two-person" },
    ],
    policy: (p) => ({
      carrying: true,
      mobility: {
        ...p.mobility,
        archetypes: p.mobility!.archetypes.map((a) =>
          a.id === "beacon.chest-kind" ? { ...a, mobility: "world" } : a,
        ),
      },
      games: acts.map((act) => game(act, { is: "acted", act })),
      fastenings: [
        { id: "catch", kind: "latch", on: { spaceId: hall, exit: "north" }, withstands: 1 },
      ],
      spaces: p.spaces.map((r) =>
        r.id === hall
          ? {
              ...r,
              exits: [...r.exits, { name: "wall", to: "beacon.gallery", way: { high: true } }],
            }
          : r,
      ),
    }),
  });
  await call("play_join", { name: "Bo" });
  for (const [id, expected] of [
    ["force", "Force the way north."],
    ["bar", "Bar Chest with Chair."],
    ["leg-up", "Ask Bo to give you a leg up at wall."],
    ["lift", "Ask Bo to lift Chest with you."],
    ["brace", "Brace the way north with Hammer."],
    ["give", "Give Hammer to Bo."],
  ]) {
    const { token } = (await call("play_join")).value;
    if (id === "brace" || id === "give") {
      const took = await call("shared_carry", { token, act: "pickup", thingId: hammer });
      expect(took.value.outcome, took.text).toMatchObject({ status: "committed" });
    }
    const r = await call("play_act", { token, action: { kind: "game-start", game: id } });
    expect(r.value.outcome, r.text).toMatchObject({ status: "committed" });
    const hint = await call("play_hint", { token, level: "answer" });
    expect.soft(hint.value.hint?.text, id).toBe(expected);
    if (id === "brace") await call("shared_carry", { token, act: "drop", thingId: hammer });
    await call("shared_leave", { token });
  }
});

it("finds a fresh wait after a minute and a partner's shared win from a dead end", async ({
  onTestFinished,
}) => {
  const race = game("race", { is: "player-in", space: tower }, 2);
  const { call } = await (await guestWorlds(onTestFinished))("partners", true, undefined, {
    modelsOff: true,
    time: "play",
    policy: (p) => ({
      games: [
        game("pause", {
          is: "all",
          of: [
            { is: "player-in", space: tower },
            { is: "acted", act: "wait" },
          ],
        }),
        { ...race, endings: race.endings.map((e) => ({ ...e, others: "win" })) },
      ],
      spaces: p.spaces.map(({ denyEntry, ...room }) => ({
        ...room,
        exits:
          room.id === hall
            ? [
                { name: "north", to: tower },
                { name: "down", to: "beacon.store" },
              ]
            : [],
      })),
    }),
  });
  const join = async (name: string) => (await call("play_join", { name })).value;
  const act = async (token: string, action: object) => {
    const r = await call("play_act", { token, action });
    expect(r.value.outcome, r.text).toMatchObject({ status: "committed" });
  };
  const hint = async (token: string) =>
    (await call("play_hint", { token, level: "answer" })).value.hint?.text;
  const solo = await join("Cy");
  await act(solo.token, { kind: "game-start", game: "pause" });
  await act(solo.token, { kind: "wait", minutes: 1 });
  await act(solo.token, { kind: "go", exit: "north" });
  expect.soft(await hint(solo.token)).toBe("Wait 1 minute.");
  await act(solo.token, { kind: "wait", minutes: 1 });
  const a = await join("Ada"),
    b = await join("Bo");
  await act(a.token, { kind: "game-start", game: "race" });
  await act(a.token, { kind: "game-invite", gameId: "game-2", personaId: b.personaId });
  await act(b.token, { kind: "game-join", gameId: "game-2" });
  await act(a.token, { kind: "go", exit: "down" });
  expect(await hint(a.token)).toBe("Ask someone for help.");
  await act(b.token, { kind: "go", exit: "north" });
});
