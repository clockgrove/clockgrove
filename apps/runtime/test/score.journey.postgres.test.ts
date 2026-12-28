// test-tier: 1
// test-seconds: 14
// test-claim: A living game's private score explanations follow acts, perceptions and undo.
// test-reason: Requires two authenticated guests in a private world, replay and actual command receipts.
import { expect, it } from "vitest";
import { outcomeText } from "../../../templates/play-view/index.js";
import { guestWorlds } from "./guest-shared-world.js";

it("explains only my points and what I perceived, through undo", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const when = { is: "player-in", space: "beacon.gallery" };
  const game = {
    id: "sights",
    name: "Sights",
    about: "Explore together.",
    players: { min: 1, max: 2 },
    start: { on: "world" },
    score: {
      name: "Finds",
      shared: true,
      maximum: 8,
      ranks: [
        { score: 0, title: "Visitor" },
        { score: 2, title: "Scout" },
        { score: 8, title: "Keeper" },
      ],
      points: [
        { id: "view", worth: 3, says: "You reached the lookout.", when },
        { id: "fee", worth: -1, says: "You paid the stair toll.", when },
        {
          id: "secret",
          worth: 6,
          says: "Hidden lantern.",
          when: { is: "elapsed", ms: 3600000000 },
        },
      ],
    },
    endings: [
      {
        id: "done",
        name: "Done",
        how: "Stay a long time.",
        says: "Time is up.",
        when: { is: "elapsed", ms: 3600000000 },
        result: "neither",
      },
    ],
  };
  const { call } = await start("scores", true, undefined, {
    time: "either",
    policy: {
      games: [
        game,
        {
          ...game,
          id: "race",
          name: "Race",
          score: { name: "Finish" },
          endings: [{ ...game.endings[0], when, points: 4, says: "First up!" }],
        },
      ],
    },
  });
  const ask = async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await call(tool, args);
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const guest = await ask("play_join");
  const { token, invitation } = await ask("play_start", {
    token: guest.token,
    key: "own",
    time: "play",
    entry: "invited",
  });
  const other = (await ask("play_join", { invitation })).token;
  const view = async (by = token) => (await ask("play_games", { token: by })).playing[0];
  const initial = await view();
  const gameId = initial.id;
  const zero = { name: "Finds", yours: 0, shared: 0, maximum: 8, rank: "Visitor", changes: [] };
  expect(initial.score).toEqual(zero);
  await ask("shared_examine", { token, target: "beacon.desk" });
  const history = async (by: string) =>
    (await ask("play_why", { token: by, thing: "beacon.desk" })).entries;
  expect(await history(token)).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining("You look closely at Desk") }),
  );
  expect(JSON.stringify(await history(other))).not.toContain("You look closely");
  const thing = "beacon.hammer";
  await ask("shared_carry", { token, act: "pickup", thingId: thing });
  expect((await ask("play_why", { token, thing })).entries).toContainEqual(
    expect.objectContaining({ text: expect.stringMatching(/^You picked up /u) }),
  );
  const move = () => ask("play_act", { token, action: { kind: "go", exit: "north" } });
  const answer = await move();
  const commandId = answer.outcome.scoreChanges[0].commandId;
  expect(commandId).toEqual(expect.any(String));
  const changes = [
    { worth: 3, says: "You reached the lookout." },
    { worth: -1, says: "You paid the stair toll." },
  ].map((change) => ({ ...change, act: "move", commandId, at: expect.stringMatching(/^\d+$/u) }));
  const bonus = {
    gameId: "game-2",
    commandId,
    act: "move",
    worth: 4,
    says: "First up!",
    at: expect.stringMatching(/^\d+$/u),
  };
  expect(answer.outcome.scoreChanges).toEqual([
    ...changes.map((change) => ({ ...change, gameId })),
    bonus,
  ]);
  expect(outcomeText(answer.outcome)).toContain(
    "+3 You reached the lookout.\n-1 You paid the stair toll.",
  );
  expect((await ask("play_why", { token, gameId: "game-2" })).score).toEqual({
    name: "Finish",
    maximum: 4,
    yours: 4,
    changes: [{ act: "move", commandId, worth: 4, says: "First up!", at: bonus.at }],
  });
  const score = { ...zero, yours: 2, shared: 2, rank: "Scout", changes };
  expect((await view()).score).toEqual(score);
  const why = async (by = token) => (await ask("play_why", { token: by, gameId })).score;
  expect(await why()).toEqual(score);
  const mover = initial.players.find((p: { you: boolean }) => p.you);
  expect(await why(other)).toEqual({
    ...zero,
    shared: 2,
    unseenWorth: 0,
    sharedChanges: [3, -1].map((worth) => ({
      worth,
      at: bonus.at,
      act: "move",
      actor: { id: mover.id, name: mover.name },
      player: mover.id,
      description: `${mover.name} left Lighthouse hall.`,
    })),
  });
  expect(JSON.stringify(await view(other))).not.toMatch(/lookout|stair toll/u);
  expect(JSON.stringify([initial, answer, await view()])).not.toMatch(
    /secret|Hidden lantern|Keeper/u,
  );
  const undo = (await ask("play_undo", { token })).outcome;
  expect(undo.status).toBe("committed");
  expect(undo.scoreChanges).toContainEqual(
    expect.objectContaining({ worth: -3, says: "You reached the lookout." }),
  );
  expect(undo.scoreChanges).toContainEqual(
    expect.objectContaining({ worth: -4, says: "First up!" }),
  );
  expect(await why()).toEqual(zero);
  const again = await move();
  const second = again.outcome.scoreChanges[0].commandId;
  expect(second).not.toBe(commandId);
  expect(await why()).toEqual({
    ...score,
    changes: changes.map((change) => ({ ...change, commandId: second })),
  });
});
