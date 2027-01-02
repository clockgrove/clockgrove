// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 19
// test-claim: Guest hint purchases recheck the price, respect the score floor and survive undo.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("quotes a hint before charging and keeps the payment through undo", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const nudge = "Try again later.";
  const pointer = "Take a closer look.";
  const answer = "Look down.";
  const safe = { kind: "act", act: {}, answers: { first: "no" } } as const;
  const { call } = await start("costs", true, undefined, {
    time: "play",
    refereeScript: { [nudge]: safe, [pointer]: safe, [answer]: safe },
    policy: {
      games: ["plain", "debt"].map((id) => ({
        id,
        name: id,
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
        score: {
          name: "Sights",
          points: [{ id: "here", worth: 2, when: { is: "player-in", space: "beacon.hall" } }],
        },
        hints: [{ nudge, pointer, answer }],
        hintCosts: { pointer: 1, answer: 5 },
        hintCostSays: { answer: "You bought the solution." },
        allowNegativeHintScore: id === "debt",
      })),
    },
  });
  const guest = (await call("play_join")).value;
  const { token } = (await call("play_start", { token: guest.token, key: "mine" })).value;
  const act = async (action: object) => (await call("play_act", { token, action })).value.outcome;
  const ask = async (level: string, gameId: string) =>
    (await call("play_hint", { token, level, gameId })).value.hint;
  const playing = async () => (await call("play_games", { token })).value.playing;
  expect(await act({ kind: "game-start", game: "plain" })).toMatchObject({ status: "committed" });
  const [{ id }] = await playing();
  expect((await ask("nudge", id)).text).toBe(nudge);
  const quote = await ask("pointer", id);
  expect(quote).toMatchObject({ cost: 1, text: "This hint costs 1 point. Take it?" });
  expect(JSON.stringify(quote)).not.toContain(pointer);
  const high = await ask("answer", id);
  expect(high.cost).toBe(2);
  expect((await playing())[0].players[0].score).toBe(2);
  await call("play_hint", { token, assists: false });
  expect(await act(quote.action)).toMatchObject({ status: "refused", code: "hints-off" });
  expect((await playing())[0].players[0].score).toBe(2);
  await call("play_hint", { token, assists: true });
  expect(await act(quote.action)).toMatchObject({
    status: "committed",
    scoreChanges: [{ gameId: id, act: "game-hint", worth: -1, says: "Hint (pointer)" }],
  });
  expect((await playing())[0].players[0].score).toBe(1);
  const back = (await call("play_undo", { token, key: "back" })).value.outcome;
  expect(back).toMatchObject({
    status: "committed",
    undone: { kept: expect.arrayContaining(["Hint (pointer): -1 on Sights"]) },
  });
  expect((await playing())[0].players[0].score).toBe(1);
  expect((await ask("pointer", id)).text).toBe(pointer);
  expect(await act(quote.action)).toMatchObject({ status: "refused" });
  expect(await act(high.action)).toMatchObject({ status: "refused" });
  expect(await act((await ask("answer", id)).action)).toMatchObject({ status: "committed" });
  expect((await playing())[0].players[0].score).toBe(0);
  // Take back the last payment and then the start itself, including the two earned points.
  for (const key of ["again", "before-start"])
    expect((await call("play_undo", { token, key })).value.outcome.status).toBe("committed");
  expect(await playing()).toEqual([]);
  expect(await act({ kind: "game-start", game: "plain" })).toMatchObject({ status: "committed" });
  expect((await playing())[0].players[0].score).toBe(0);
  const restarted = (await playing())[0].id;
  expect((await ask("answer", restarted)).text).toBe(answer);
  const restored = await call("play_why", { token, gameId: restarted });
  expect(restored.value.score.changes).toContainEqual(
    expect.objectContaining({
      fromGameId: id,
      worth: -1,
      says: "You bought the solution.",
    }),
  );
  expect(await act({ kind: "game-start", game: "debt" })).toMatchObject({ status: "committed" });
  const debt = await ask("answer", (await playing())[1].id);
  expect(debt.cost).toBe(5);
  const charge = { act: "game-hint", worth: -5, says: "You bought the solution." };
  expect(await act(debt.action)).toMatchObject({ status: "committed", scoreChanges: [charge] });
  const why = await call("play_why", { token, gameId: (await playing())[1].id });
  expect(why.value.score.changes.at(-1)).toMatchObject(charge);
  expect((await playing())[1].players[0].score).toBe(-3);
});
