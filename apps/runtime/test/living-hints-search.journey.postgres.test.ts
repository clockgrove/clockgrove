// test-tier: 1
// test-seconds: 20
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
        game("discover", { is: "sensed", thing: "beacon.axe-01" }),
      ],
    }),
  });
  for (const [id, text] of [
    ["record", "Answer the question with evidence from your notebook."],
    ["trace", "Pick up Hammer."],
    ["sound", "Listen here."],
    ["quiet", "Light Hammer."],
    ["count", "Pick up Hammer."],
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
