// test-tier: 1
// test-seconds: 5.9
// test-claim: An ordered character waits for the visitor and plays the authored fallback without a model answer.
// test-reason: Verify installed actor identity, guest play and durable facts through the Worker.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("waits for the player before the pilot agrees by fallback", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call, fixture, client } = await start("characters", true, undefined, {
    time: "play",
    policy: {
      steppedOutBody: "out",
      games: [
        {
          id: "table",
          name: "Table",
          about: "Take the hammer.",
          start: { on: "world" },
          players: { min: 1, max: 2 },
          turns: {
            acts: ["take", "game-agree"],
            pieces: ["beacon.hammer"],
            leaveOnExit: false,
            characters: [
              {
                actorId: "beacon.pilot",
                fallback: "game-agree",
                model: { alias: "unconfigured", maxCostMicrousd: 1, options: ["game-pass"] },
              },
            ],
            phases: [
              { id: "orders", rule: "ordered", end: { count: 2 } },
              { id: "talk", rule: "free", end: { count: 1 } },
            ],
          },
          endings: [
            {
              id: "late",
              name: "Late",
              how: "Five minutes pass.",
              says: "Time is up.",
              when: { is: "elapsed", ms: 300000 },
              result: "neither",
              others: "neither",
            },
          ],
        },
      ],
    },
  });
  expect(client.getServerVersion()).toMatchObject({
    title: "Table",
    description: "Take the hammer.",
  });
  const { token, world } = (await call("play_start", { entry: "one" })).value;
  const { worldId } = world;
  const sql = truthOf(fixture as never);
  const game = async () => (await call("play_games", { token })).value.playing[0];
  const replies = () =>
    sql(`SELECT string_agg(payload#>>'{fact,action}', ',' ORDER BY partition_sequence)
    FROM clockgrove.events WHERE world_id='${worldId}' AND payload#>>'{fact,personaId}'='beacon.pilot'`);
  const opened = await game();
  expect(opened.turn).toMatchObject({ id: "orders", player: { you: true } });
  expect(await replies()).toBe("game-join");
  await call("carry", { token, act: "pickup", thingId: "beacon.hammer" });
  expect((await game()).turn).toMatchObject({ id: "orders", acts: 1, player: { you: true } });
  expect(await replies()).toBe("game-join");
  await call("action", { token, kind: "game-pass", gameId: opened.id });
  expect(await replies()).toBe("game-join,game-agree,game-turn,game-pass,game-turn");
  expect(
    await sql(`SELECT count(*) FROM clockgrove.command_receipts
    WHERE target_address->>'worldId'='${worldId}' AND character_answer ? 'gameCharacters'`),
  ).toBe("1");
  const after = await game();
  expect(after.turn.id).toBe("talk");
  expect(after.players[1]).toMatchObject({ agrees: true, you: false });
  await call("action", { token, kind: "game-give-up", gameId: opened.id });
  expect((await call("play_games", { token })).value.ended[0]).toMatchObject({
    ending: "abandoned",
  });
});
