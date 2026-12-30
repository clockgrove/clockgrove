// test-tier: 1
// test-seconds: 16
// test-claim: A stopped clock preserves a playable turn through its wall deadline and quiet hours.
// test-reason: The clock, player moves and the news sweep share real PostgreSQL state.
import { expect, it } from "vitest";
import { HOUR, MINUTE } from "./night-town.js";
import { atTables, table } from "./waiting-table.js";

it("tells Ada of a playable turn past its paused deadline", async ({ onTestFinished }) => {
  const { sql, ada, bo, pass, sweep, decided } = await atTables(
    onTestFinished,
    [table("tools", "beacon.hammer", 1)],
    "own",
  );
  // An own-time world starts paused. Even the shortest allowed deadline cannot pass the seat.
  await pass(bo.token, "game-1");
  const deadline = await sql(`SELECT payload#>>'{fact,turn,deadline}' FROM clockgrove.events
    WHERE payload#>>'{fact,turn,holder,personaId}' = '${ada.personaId}'`);
  expect(Number(deadline)).toBeGreaterThan(0);
  expect(Number(deadline)).toBeLessThanOrEqual(Date.now());
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await decided()).toBe("delayed:quiet_hours");
  expect(await sweep(3 * HOUR)).toHaveLength(1);
  expect(await sweep(4 * HOUR)).toEqual([]);
  await pass(ada.token, "game-1");
});
