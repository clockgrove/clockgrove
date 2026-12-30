// test-tier: 1
// test-seconds: 16
// test-claim: A stopped clock preserves a playable turn through its wall deadline and quiet hours.
// test-reason: The clock, player moves and the news sweep share real PostgreSQL state.
import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
import { HOUR, MINUTE } from "./night-town.js";
import { atTables, table } from "./waiting-table.js";

import { controlClock } from "./wickerfold-world.js";

it("tells Ada of a playable turn past its paused deadline", async ({ onTestFinished }) => {
  const { world, sql, ada, bo, pass, sweep, decided } = await atTables(
    onTestFinished,
    [table("tools", "beacon.hammer", 4000)],
    "own",
  );
  // Only a running world assigns a deadline to a newly opened turn.
  expect((await controlClock(world, { ...world.scope }, "ResumeWorld")).ok).toBe(true);
  await pass(bo.token, "game-1");
  expect((await controlClock(world, { ...world.scope }, "PauseWorld")).ok).toBe(true);
  const deadline = await sql(`SELECT payload#>>'{fact,turn,deadline}' FROM clockgrove.events
    WHERE payload#>>'{fact,turn,holder,personaId}' = '${ada.personaId}'`);
  expect(Number(deadline)).toBeGreaterThan(Date.now());
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await decided()).toBe("delayed:quiet_hours");
  expect(await sweep(3 * HOUR)).toHaveLength(1);
  expect(await sweep(4 * HOUR)).toEqual([]);
  await setTimeout(Math.max(0, Number(deadline) - Date.now() + 1));
  expect(Date.now()).toBeGreaterThanOrEqual(Number(deadline));
  await pass(ada.token, "game-1");
});
