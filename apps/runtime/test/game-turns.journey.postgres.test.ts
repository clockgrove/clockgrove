// test-tier: 1
// test-seconds: 25
// test-claim: A stepped-out player's absolute deadline wakes an idle play world and earns exactly one round.
// test-reason: Only the real owner alarm and journal prove progress with no further commands.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("closes an unattended round at its deadline and earns its length once", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call, fixture } = await start("rounds", true, undefined, {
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
            acts: ["take"],
            pieces: ["beacon.hammer"],
            leaveOnExit: false,
            phases: [
              {
                id: "orders",
                rule: "together",
                lengthMs: 60000,
                deadlineMs: 4000,
                waitFor: "everyone",
                advance: true,
              },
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
  const { token, world } = (await call("start_world", { entry: "one" })).value;
  const { worldId } = world;
  const sql = truthOf(fixture as never);
  const now = () =>
    sql(`SELECT simulation_time FROM clockgrove.partition_states WHERE world_id='${worldId}'`);
  const before = BigInt(await now());
  const turn = async () => (await call("shared_games", { token })).value.playing[0].turn;
  const opened = await turn();
  expect(opened).toMatchObject({ id: "orders", deadline: expect.any(String) });
  expect((await call("shared_leave", { token, stepOut: true })).value.outcome.status).toBe(
    "committed",
  );
  const phases = () =>
    sql(`SELECT string_agg(payload#>>'{fact,turn,phase}', ',' ORDER BY partition_sequence)
    FROM clockgrove.events WHERE world_id='${worldId}' AND payload#>>'{fact,action}'='game-turn'`);
  expect(await phases()).toBe("orders");
  await expect.poll(phases, { timeout: 15000, interval: 200 }).toBe("orders,talk");
  const closed =
    await sql(`SELECT floor(extract(epoch FROM recorded_at)*1000) FROM clockgrove.events
    WHERE world_id='${worldId}' AND payload#>>'{fact,turn,phase}'='talk'`);
  expect(BigInt(closed)).toBeGreaterThanOrEqual(BigInt(opened.deadline));
  await expect.poll(now).toBe(String(before + 60000n));
  expect(await turn()).toMatchObject({ id: "talk" });
  expect(
    await sql(
      `SELECT count(*) FROM clockgrove.events WHERE world_id='${worldId}' AND payload->>'reason'='game-round'`,
    ),
  ).toBe("1");
});
