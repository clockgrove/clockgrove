// test-tier: 1
// test-seconds: 14
// test-claim: A tested pickup explains its points, personal ceiling and shared finish.
// test-reason: Two guests read the committed score and ending through their own perceptions.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("explains a tested pickup and who finished the game", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const thingId = "beacon.hammer";
  const { call } = await start("credit", true, undefined, {
    time: "play",
    policy: {
      games: [
        {
          id: "lift",
          name: "Lift",
          about: "Lift together.",
          players: { min: 2, max: 2 },
          start: { on: "players" },
          tests: [
            {
              id: "strength",
              act: { kind: "pickup", objectId: thingId },
              does: "Lift the hammer.",
              good: { happens: true, words: "Nimbly." },
              fair: { happens: true, words: "Just." },
              poor: { happens: false, words: "Too heavy." },
            },
          ],
          score: {
            name: "Style",
            shared: true,
            points: [
              { id: "clean", worth: 3, when: { is: "tried", test: "strength", result: "good" } },
              { id: "slip", worth: -1, when: { is: "tried", test: "strength", result: "poor" } },
            ],
          },
          endings: [
            {
              id: "up",
              name: "Up",
              how: "Take the hammer.",
              says: "Up!",
              when: { is: "player-holds", thing: thingId },
              result: "win",
              points: 2,
            },
          ],
        },
      ],
    },
  });
  const ask = async (tool: string, args: Record<string, unknown>) => {
    const result = await call(tool, args);
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const { token, invitation } = await ask("start_world", { entry: "invited" });
  const other = await ask("enter_world", { invitation });
  const act = async (by: string, action: object) =>
    expect((await ask("play_act", { token: by, action })).outcome.status).toBe("committed");
  await act(token, { kind: "game-start", game: "lift" });
  const [{ id: gameId, score }] = (await ask("play_games", { token })).playing;
  expect(score.maximum).toBe(5);
  await act(token, { kind: "game-invite", gameId, personaId: other.personaId });
  await act(other.token, { kind: "game-join", gameId });
  const { outcome } = await ask("shared_try", {
    token: other.token,
    gameId,
    result: "good",
    act: "pickup",
    thingId,
  });
  const skill = { test: "strength", result: "good" };
  expect(outcome.scoreChanges[0]).toMatchObject({ skill, worth: 3 });
  const why = await ask("play_why", { token: other.token, gameId });
  expect(why.score).toMatchObject({
    maximum: 5,
    yours: 5,
    changes: [{ skill, worth: 3 }, { worth: 2 }],
  });
  const [ending] = (await ask("play_games", { token })).ended;
  expect(ending.actor).toEqual({ id: other.personaId, name: expect.any(String) });
  expect(JSON.stringify(ending)).not.toContain("strength");
});
