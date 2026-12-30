// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 14
// test-claim: Unperceived goals withhold neutral words and prices, and an ambiguous winning act gives the author's fallback.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("requires personal discovery before help or payment and falls back for ambiguous acts", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const game = {
    name: "Tools",
    about: "Find tools.",
    players: { min: 1, max: 2 },
    start: { on: "players" },
    hintFallback: "Think again.",
    hintCosts: { answer: 2 },
    allowNegativeHintScore: true,
  };
  const ending = { id: "found", name: "Found", how: "Find it.", says: "Done.", result: "win" };
  const { call } = await start("goals", true, undefined, {
    modelsOff: true,
    time: "play",
    policy: (policy) => ({
      entities: policy.entities.map((item) =>
        item.id === "beacon.axe-01" ? { ...item, discoverBy: "touch", name: "Hammer" } : item,
      ),
      games: [
        {
          ...game,
          id: "find",
          endings: [{ ...ending, when: { is: "elapsed", ms: 300000 } }],
          score: {
            name: "Tools",
            points: [
              {
                id: "pair",
                worth: 1,
                when: {
                  is: "all",
                  of: [
                    { is: "player-holds", thing: "beacon.hammer" },
                    { is: "player-holds", thing: "beacon.axe-01" },
                  ],
                },
              },
            ],
          },
          hints: [
            { point: "pair", nudge: "Try both.", pointer: "Two.", answer: "Take both." },
            { nudge: "Keep going.", pointer: "Go on.", answer: "Carry on." },
          ],
        },
        {
          ...game,
          id: "fetch",
          name: "Fetch",
          endings: [{ ...ending, when: { is: "player-holds", thing: "beacon.hammer" } }],
          walkthroughHints: {},
        },
      ],
    }),
  });
  const ada = (await call("play_join")).value;
  const bo = (await call("play_join")).value;
  async function act(token: string, action: object, status = "committed") {
    const result = await call("play_act", { token, action });
    expect(result.value.outcome, result.text).toMatchObject({ status });
  }
  const ask = async (token: string, gameId: string, level = "answer") =>
    (await call("play_hint", { token, gameId, level })).value.hint;
  await act(ada.token, { kind: "game-start", game: "find" });
  const gameId = (await call("play_games", { token: ada.token })).value.playing[0].id;
  await act(ada.token, { kind: "game-invite", gameId, personaId: bo.personaId });
  await act(bo.token, { kind: "game-join", gameId });
  expect((await ask(ada.token, gameId, "nudge")).text).toBe("Think again.");
  const withheld = {
    gameId,
    game: "Tools",
    level: "answer",
    text: "Think again.",
  };
  expect(await ask(ada.token, gameId)).toEqual(withheld);
  expect(
    (await call("play_hint", { token: ada.token, gameId, level: "answer", preview: true })).value
      .hint,
  ).toEqual(withheld);
  const buy = { kind: "game-hint", gameId, quote: "hint 1 answer for 2" };
  await act(ada.token, buy, "refused");
  await act(ada.token, { kind: "game-start", game: "fetch" });
  const fetchId = (await call("play_games", { token: ada.token })).value.playing.find(
    (g: { id: string }) => g.id !== gameId,
  ).id;
  expect((await ask(ada.token, fetchId, "pointer")).text).toBe("Pay attention to Hammer.");
  await act(ada.token, { kind: "touch" });
  expect((await ask(ada.token, gameId, "nudge")).text).toBe("Try both.");
  expect((await ask(bo.token, gameId, "nudge")).text).toBe("Think again.");
  expect(await ask(ada.token, gameId)).toMatchObject({ cost: 2, action: buy });
  await act(ada.token, buy);
  expect((await ask(ada.token, gameId)).text).toBe("Take both.");
  expect(await ask(ada.token, fetchId)).toEqual({
    gameId: fetchId,
    game: "Fetch",
    level: "answer",
    text: "Think again.",
  });
});
