// test-tier: 1
// test-seconds: 20
// test-claim: A wait remains possible after a minute and a partner can still win for a stranded player.
// test-reason: The play clock and two guest identities must survive separate commands in the journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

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
  await act(solo.token, { kind: "sleep", minutes: 1 });
  await act(solo.token, { kind: "go", exit: "north" });
  expect.soft(await hint(solo.token)).toBe("Wait 1 minute.");
  await act(solo.token, { kind: "sleep", minutes: 1 });
  const a = await join("Ada"),
    b = await join("Bo");
  await act(a.token, { kind: "game-start", game: "race" });
  await act(a.token, { kind: "game-invite", gameId: "game-2", personaId: b.personaId });
  await act(b.token, { kind: "game-join", gameId: "game-2" });
  await act(a.token, { kind: "go", exit: "down" });
  expect(await hint(a.token)).toBe("Ask someone for help.");
  await act(b.token, { kind: "go", exit: "north" });
});
