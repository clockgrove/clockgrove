// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4.6
// test-claim: A private game's outcome events reach only its own player without touching its
//   activity, end with the game and replay from a cursor up to the win after a restart
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { guestWorlds, moveNorth } from "./guest-shared-world.js";

it("streams a private game's outcome only to its own player, through its end and a reconnect", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const open = await start("open", false, undefined, {
    policy: { game: { win: { kind: "moved", spaceId: "beacon.gallery" } } },
  });
  const { call, world } = open;
  const [
    {
      value: { gameId, token },
    },
    { value: other },
  ] = await Promise.all([call("start_game"), call("start_game")]);
  await expect(
    open.listen("visitor.outcome", { gameId, token: other.token }, "poll"),
  ).rejects.toMatchObject({ kind: "forbidden" });
  await expect(
    open.listen("visitor.outcome", { gameId, token: world.owner.credential }, "poll"),
  ).rejects.toMatchObject({ kind: "forbidden" });

  const [directory] = await readdir(open.state);
  using db = new DatabaseSync(join(open.state, directory!, "games.sqlite"));
  const activity = db.prepare(`
    SELECT expires_at, (SELECT count(*) FROM game_calls WHERE game_id = games.id) AS calls,
      (SELECT count(*) FROM read_audit WHERE game_id = games.id) AS reads
    FROM games WHERE id = ?
  `);
  const baseline = activity.get(gameId);
  expect(baseline).toBeDefined();
  const capped = { gameId: other.gameId, token: other.token };
  const [gamePoll, gameStream, endPoll] = await Promise.all([
    open.listen("visitor.outcome", { gameId, token }, "poll"),
    open.listen("visitor.outcome", { gameId, token }, "push"),
    open.listen("visitor.outcome", capped, "poll"),
  ]);
  expect(activity.get(gameId)).toEqual(baseline);
  // Reproduce turn exhaustion without playing every turn. The answer still says "playing".
  db.prepare("UPDATE games SET status = 'ended' WHERE id = ?").run(capped.gameId);
  await expect(open.listen("visitor.speech", capped, "poll")).rejects.toMatchObject({
    kind: "forbidden",
  });
  const outcome = {
    name: "visitor.outcome",
    arguments: { gameId, token },
    delivery: "poll",
  } as const;
  const paused = await open.feed.subscribe(outcome);
  const cursor = paused.cursor;
  expect(cursor).not.toBeNull();
  await paused.cancel();
  const win = await call("act", { gameId, token, action: moveNorth });
  expect(win.value.outcome).toBe("won");
  await Promise.all([
    gamePoll({ outcome: "won" }),
    gameStream({ outcome: "won" }),
    endPoll({ outcome: "ended" }),
  ]);

  await expect(open.listen("visitor.place", { gameId, token }, "poll")).rejects.toMatchObject({
    kind: "forbidden",
  });

  // The reconnected poll must stop at the win even though play has restarted.
  expect(
    (
      await fetch(`${world.origin}/v1/private-games/${gameId}/restart`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
      })
    ).ok,
  ).toBe(true);
  const reconnected = await open.feed.subscribe({ ...outcome, cursor });
  const replay = reconnected[Symbol.asyncIterator]();
  expect((await replay.next()).value.data).toEqual({ outcome: "won" });
  await expect(replay.next()).rejects.toMatchObject({ kind: "forbidden" });
  await reconnected.cancel();
});
