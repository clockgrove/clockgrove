// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 19
// test-claim: A wait reports authored gains and losses only through its own clock advance.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("reports elapsed awards and penalties once even on replay", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("waitscore", true, undefined, {
    time: "play",
    policy: {
      games: [
        {
          id: "watch",
          name: "Watch",
          about: "Stay awake.",
          players: { min: 1, max: 2 },
          start: { on: "world" },
          score: {
            name: "Time",
            points: [
              {
                id: "watch",
                worth: 4,
                says: "You stood watch.",
                when: { is: "elapsed", ms: 60000 },
              },
              {
                id: "toll",
                worth: -2,
                says: "The watch cost oil.",
                when: { is: "elapsed", ms: 120000 },
              },
              {
                id: "extra",
                worth: 8,
                says: "Another watch.",
                when: { is: "elapsed", ms: 240000 },
              },
            ],
          },
          endings: [
            {
              id: "done",
              name: "Done",
              how: "Wait.",
              says: "Dawn.",
              when: { is: "elapsed", ms: 600000 },
              result: "neither",
            },
          ],
        },
      ],
    },
  });
  const { token } = (await call("start_world", { entry: "one" })).value;
  const action = { kind: "stand", instruction: { kind: "task", task: "listen" } };
  expect((await call("play_act", { token, action })).value.outcome.status).toBe("committed");
  const sleep = async (key: string) =>
    (await call("shared_sleep", { token, minutes: 3, key })).value.outcome;
  const first = await sleep("first");
  expect(first.scoreChanges).toEqual([
    { gameId: "game-1", act: "world", at: expect.any(String), worth: 4, says: "You stood watch." },
    {
      gameId: "game-1",
      act: "world",
      at: expect.any(String),
      worth: -2,
      says: "The watch cost oil.",
    },
  ]);
  expect((await sleep("next")).scoreChanges).toMatchObject([{ worth: 8 }]);
  await sleep("third");
  const last = await sleep("last");
  expect(last.endings).toEqual([
    {
      gameId: "game-1",
      game: "watch",
      ending: "done",
      says: "Dawn.",
      result: "neither",
      score: 10,
    },
  ]);
  expect((await sleep("last")).endings).toEqual(last.endings);
  const replay = await sleep("first");
  expect(replay.scoreChanges).toEqual(first.scoreChanges);
  expect(replay).not.toHaveProperty("endings");
});
