// test-tier: 0
// test-seconds: 7
// test-claim: Guest hints release only cleared words and distinguish a fallback from a game without hints.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("screens each level and gives the author's plain replies", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const game = {
    about: "Look around.",
    players: { min: 1, max: 2 },
    start: { on: "players" },
    endings: [
      {
        id: "late",
        name: "Late",
        how: "Five minutes pass.",
        says: "Time is up.",
        when: { is: "elapsed", ms: 300000 },
        result: "neither",
      },
    ],
  };
  const nudge = "Look again.";
  const pointer = "Speak to the pilot in the tower.";
  const answer = "Take the hidden key.";
  const host = await start("help", true, undefined, {
    time: "play",
    refereeScript: {
      [nudge]: { kind: "act", act: {}, answers: { first: "no" } },
      [pointer]: { kind: "act", act: {}, answers: { first: "yes" } },
      [answer]: { kind: "act", act: {}, answers: { first: "unknown" } },
    },
    policy: {
      games: [
        {
          ...game,
          id: "guided",
          name: "Guided",
          hints: [{ nudge, pointer, answer }],
          hintFallback: "Think it over.",
        },
        { ...game, id: "alone", name: "Alone", noHints: "You are on your own." },
      ],
    },
  });
  const {
    call,
    world: { scope },
  } = host;
  async function begin(game: string) {
    const { token } = (await call("play_join")).value;
    const began = await call("play_act", { token, action: { kind: "game-start", game } });
    expect(began.value.outcome, began.text).toMatchObject({ status: "committed" });
    return async (level: string) => (await call("play_hint", { token, level })).value;
  }
  const ask = await begin("guided");
  expect((await ask("nudge")).hint.text).toBe("Look again.");
  expect((await ask("pointer")).hint.text).toBe("Think it over.");
  expect((await ask("answer")).hint.text).toBe("Think it over.");
  await journalOf(host).read("SELECT clockgrove.configure_referee($1,$2,false,0)", [
    scope.tenantId,
    scope.worldId,
  ]);
  expect((await ask("nudge")).hint.text).toBe("Think it over.");
  const alone = await begin("alone");
  expect((await alone("nudge")).outcome).toEqual({
    status: "refused",
    code: "no-hint",
    reason: "You are on your own.",
  });
});
