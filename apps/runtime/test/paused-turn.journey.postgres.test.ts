// test-tier: 1
// test-seconds: 16
// test-claim: A stopped clock preserves a playable turn through its wall deadline and quiet hours.
// test-reason: The owner clock command, player moves and the news sweep share real PostgreSQL state.
import { expect, it } from "vitest";
import { HOUR, MINUTE } from "./night-town.js";
import { atTables, table } from "./waiting-table.js";
import { controlClock } from "./wickerfold-world.js";

it("tells Ada of a playable turn past its paused deadline", async ({ onTestFinished }) => {
  const { world, ada, bo, pass, sweep, decided } = await atTables(
    onTestFinished,
    [table("tools", "beacon.hammer", HOUR)],
    "own",
  );
  expect((await controlClock(world, { ...world.scope }, "ResumeWorld")).ok).toBe(true);
  await pass(bo.token, "game-1");
  expect((await controlClock(world, { ...world.scope }, "PauseWorld")).ok).toBe(true);
  expect(await sweep(15 * MINUTE)).toEqual([]);
  expect(await decided()).toBe("delayed:quiet_hours");
  expect(await sweep(3 * HOUR)).toHaveLength(1);
  expect(await sweep(4 * HOUR)).toEqual([]);
  await pass(ada.token, "game-1");
});
