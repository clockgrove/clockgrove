// test-tier: 1
// test-seconds: 16
// test-claim: Both games and both skip requests survive batching and only the withdrawn request disappears overnight.
// test-reason: Personal scene evidence, quiet hours and the signed post meet in a served PostgreSQL town.
import { expect, it } from "vitest";
import { HOUR, MINUTE } from "./night-town.js";
import { atTables, table } from "./waiting-table.js";

it("keeps each game and each outstanding voter through quiet hours", async ({ onTestFinished }) => {
  const { ada, bo, call, pass, sql, say, sweep } = await atTables(onTestFinished, [
    table("tools", "beacon.hammer"),
    table("lights", "beacon.glass"),
  ]);
  const third = (await call("shared_join")).value;
  await call("news", { token: ada.token, kinds: ["turn", "skip"] });
  await pass(bo.token, "game-1");
  await pass(bo.token, "game-2");
  const ask = async (token: string) => {
    const result = await call("shared_sleep", { token, minutes: 7 });
    expect(result.value.outcome?.waitingFor, result.text).toContain(ada.personaId);
  };
  await ask(bo.token);
  await ask(third.token);
  // Read the identities from the events, independently of how the sweep groups them.
  const waits = () =>
    sql(`SELECT string_agg(coalesce(e.payload#>>'{fact,gameId}', e.attribution->>'personaId'),
      ',' ORDER BY e.partition_sequence)
    FROM clockgrove.member_news_signals, jsonb_each(told) AS fact(k, item)
    JOIN clockgrove.events e ON e.event_id = item->>'eventId'`);
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await waits()).toBe(`game-1,game-2,${bo.personaId},${third.personaId}`);
  await say(third.token, "Never mind.");
  expect(await sweep(3 * HOUR)).toHaveLength(1);
  expect(await waits()).toBe(`game-1,game-2,${bo.personaId}`);
  expect(await sweep(4 * HOUR)).toEqual([]);
  // A different voter need not wait for the previous request's cooldown.
  await ask(third.token);
  expect(await sweep(5 * HOUR)).toHaveLength(1);
  expect(await sweep(6 * HOUR)).toEqual([]);
});
