// test-tier: 1
// test-seconds: 45
// test-claim: The journal records the awarding condition and point. Players see the perceived performer of rounds, rules, standing responses and sealed orders.
// test-reason: Uses the live alarm, standing instructions, guest score view and recorded scene.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { gallery, hall, hammer, journey, keeper } from "./living-play.js";
import { HOUR, nightTown } from "./night-town.js";
import { roundsGame } from "./rounds-game.js";

process.env.NATIVE_RULE_EXECUTION = "on";
function race(when: object) {
  return {
    id: "race",
    name: "Race",
    about: "Race",
    players: { min: 1, max: 2 },
    start: { on: "world" },
    score: { name: "Steps", shared: true, points: [{ id: "private-step", worth: 3, when }] },
    endings: [
      {
        id: "done",
        name: "Done",
        how: "Wait.",
        says: "Done.",
        when: { is: "elapsed", ms: 6000000 },
        result: "neither",
      },
    ],
  };
}
it("names the resident on rounds", async (ctx) => {
  const { act, run, ada, events } = await journey(ctx, {
    bell: true,
    decisionAndTideIntervalMs: 600000n,
    // Leave the keeper free for rounds instead of seeking food.
    behavior: {
      hungerWeight: 0,
      utility: {
        schemaVersion: 1,
        scorer: "clockgrove.routine-utility",
        scorerVersion: 1,
        biteQuantity: 1,
        expectationWeight: 0,
        hungerReliefPerUnit: 1000,
        perceptionRange: 5000n,
        thirstReliefPerUnit: 1000,
        thirstWeight: 0,
        travelWeight: 2000,
        unitsPerSecond: 1000n,
      },
    },
    policy: {
      livingOnly: true,
      carrying: true,
      playerNeeds: {},
      residentRounds: [
        {
          actorId: keeper,
          startSpaceId: hall,
          intervalMs: 140000,
          steps: [{ kind: "go", exit: "north" }],
        },
      ],
      games: [race({ is: "thing-in", thing: keeper, space: gallery })],
    },
  });
  await act({ kind: "rest", minutes: 1 });
  const history = await events();
  const award = history.find((e) => e.payload.fact?.action === "game-points")?.payload.fact;
  expect(award).toMatchObject({
    points: "private-step",
    worth: 3,
    when: { is: "thing-in", thing: keeper, space: gallery },
  });
  expect(award.credit.source).toMatchObject({
    personaId: keeper,
    act: "move",
    departure: { eventId: expect.any(String) },
  });
  const { score } = await run("play_why", { token: ada.token, gameId: "game-1" });
  expect(score.changes).toMatchObject([
    { worth: 3, says: "Steps", actor: { id: keeper, name: "Keeper" }, act: "move" },
  ]);
  expect(JSON.stringify(score)).not.toContain("private-step");
  expect(score.changes[0]).not.toHaveProperty("when");
});
it("credits the follower with their own standing move", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("following", true, undefined, {
    time: "play",
    policy: { carrying: true, games: [race({ is: "player-in", space: gallery })] },
  });
  const leader = (await call("start_world", {})).value;
  const follower = (await call("enter_world", { invitation: leader.invitation })).value;
  expect(
    (
      await call("shared_stand", {
        token: follower.token,
        instruction: { kind: "follow", personaId: leader.personaId },
      })
    ).value.outcome.status,
  ).toBe("committed");
  await call("play_act", { token: leader.token, action: { kind: "go", exit: "north" } });
  const { score } = (await call("play_why", { token: follower.token, gameId: "game-1" })).value;
  expect(score.changes).toMatchObject([
    { worth: 3, actor: { id: follower.personaId }, act: "move" },
  ]);
  expect(score.changes[0]).not.toHaveProperty("commandId");
});
it("uses the executed sealed order for the point and bonus", async ({ onTestFinished }) => {
  const when = { is: "player-holds", thing: hammer };
  const game = {
    ...roundsGame(hammer, { orders: { most: 1, kinds: ["take"] }, deadlineMs: 72 * HOUR }),
    players: { min: 2, max: 2 },
    score: race(when).score,
    endings: [
      { id: "done", name: "Done", how: "Take.", says: "Done.", when, points: 2, result: "win" },
    ],
  };
  game.turns.acts = ["take"];
  const { call, ada, bo } = await nightTown(onTestFinished, 3, undefined, [game]);
  const gameId = "game-1";
  for (const [token, orders] of [
    [
      ada.token,
      [{ type: "visitor.mobility", payload: { action: { kind: "pickup", objectId: hammer } } }],
    ],
    [bo.token, []],
  ] as const) {
    expect(
      (await call("play_act", { token, action: { kind: "game-orders", gameId, round: 1, orders } }))
        .value.outcome.status,
    ).toBe("committed");
  }
  await expect
    .poll(
      async () => (await call("play_why", { token: bo.token, gameId })).value.score.sharedChanges,
    )
    .toMatchObject([3, 2].map((worth) => ({ worth, act: "pickup", actor: { id: ada.personaId } })));
});

it("names the pilot who comes by rule when the player rings", async (ctx) => {
  const pilot = "beacon.pilot";
  const world = await (await guestWorlds(ctx.onTestFinished))("rulepoints", true, undefined, {
    bell: true,
    time: "play",
    modelsOff: true,
    policy: {
      carrying: true,
      livingOnly: true,
      residentRounds: [
        {
          actorId: pilot,
          startSpaceId: gallery,
          intervalMs: 600000,
          steps: [{ kind: "go", exit: "up" }],
        },
      ],
      games: [race({ is: "thing-in", thing: pilot, space: "beacon.tower" })],
    },
  });
  const { call } = world;
  const run = async (name: string, args: Record<string, unknown>) => (await call(name, args)).value;
  const { token, invitation } = await run("start_world", {});
  const witness = await run("enter_world", { invitation });
  expect(
    (await run("play_act", { token: witness.token, action: { kind: "go", exit: "north" } })).outcome
      .status,
  ).toBe("committed");
  const act = async (action: object) =>
    expect((await run("play_act", { token, action })).outcome.status).toBe("committed");
  expect(
    (await run("shared_carry", { token, act: "pickup", thingId: hammer })).outcome.status,
  ).toBe("committed");
  await act({ kind: "go", exit: "north" });
  await act({ kind: "go", exit: "up" });
  expect(
    (await run("shared_use", { token, toolId: hammer, targetId: "beacon.bell", use: "strike" }))
      .outcome.status,
  ).toBe("committed");
  const { events } = journalOf(world);
  const point = async () =>
    (await events()).find((e) => e.payload.fact?.action === "game-points")?.payload.fact;
  await expect.poll(point).toBeDefined();
  expect((await point()).credit.source).toMatchObject({ personaId: pilot, act: "move" });
  expect((await run("play_why", { token, gameId: "game-1" })).score.changes).toMatchObject([
    { worth: 3, actor: { id: pilot }, act: "move" },
  ]);
  expect(
    (await run("play_why", { token: witness.token, gameId: "game-1" })).score.changes,
  ).toMatchObject([{ worth: 3, actor: { id: pilot }, act: "move" }]);
});

it("credits the returning player's pickup after stepping out", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("returnpoints", true, undefined, {
    time: "play",
    bell: true,
    modelsOff: true,
    policy: {
      steppedOutBody: "out",
      carrying: true,
      games: [race({ is: "player-holds", thing: hammer })],
    },
  });
  const { token } = (await call("start_world", {})).value;
  expect((await call("shared_leave", { token, stepOut: true })).value.outcome.status).toBe(
    "committed",
  );
  const { outcome } = (await call("shared_carry", { token, act: "pickup", thingId: hammer })).value;
  expect(outcome.scoreChanges).toMatchObject([
    { worth: 3, act: "pickup", commandId: expect.any(String) },
  ]);
  expect((await call("play_why", { token, gameId: "game-1" })).value.score.changes).toMatchObject([
    { act: "pickup", commandId: outcome.scoreChanges[0].commandId },
  ]);
});
