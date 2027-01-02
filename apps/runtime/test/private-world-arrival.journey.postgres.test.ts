// test-tier: 1
// test-seconds: 7.5
// test-claim: Whoever comes back to a private world that rested and looks, reads its map or asks for its revision, is answered only once the time it rested has been lived through.
// test-reason: Whether a world rested, its alarm and its reads meet only in the place's own Durable Object behind the HTTP routes.
import { expect, it } from "vitest";
import { PERSON, startPrivateWorld } from "./private-world-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

/** Past the ten minutes for which an attended world is not asked again whether it may rest. */
const RESTED_MS = 11 * 60_000;

it("lives through a private world's rest before anything is read there", async () => {
  await runNativeWorldOwnerJourney("fixture", async (town) => {
    for (const [type, fields] of [
      [
        "SetClockPolicy",
        { simulationMillisecondsPerWallMillisecond: 1, catchUpCapMs: 86_400_000n },
      ],
      ["ResumeWorld", {}],
    ] as const) {
      const command = advanceCommand(town.world, type, 0n, null);
      const payload = { schemaVersion: 1, ...fields };
      const run = await town.submit({ ...command, type, payload });
      expect(run.status, JSON.stringify(run.body)).toBe(200);
    }
    const { scope, post, act } = await startPrivateWorld(town);
    await act("visitor.join", {}, PERSON);
    // Drain any alarm in flight and deliver alarms ourselves, independently of workerd's speed.
    const control = await town.request("/autonomous/configure", {
      scope,
      wallTime: "",
      commandLimit: 4, // Native SpaceDO default.
      schedule: false,
    });
    expect(control.status).toBe(200);
    const simulated = async () =>
      Number(
        await town.sql(
          `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id = '${scope.worldId}'`,
        ),
      );
    const reads = [
      ["visitors/state", {}],
      ["visitors/map", {}],
      ["private-worlds/list", { company: true }],
      ["visitors/state", {}],
      ["visitors/state", { remember: false }],
    ] as const;
    for (const [index, [path, fields]] of reads.entries()) {
      // Nobody has been there for an hour, so the alarm that falls due next rests.
      await town.sql(
        `SET session_replication_role = replica;
         UPDATE clockgrove_birth.kept_worlds SET played_at = now() - interval '61 minutes';
         UPDATE clockgrove.authority_decisions SET decided_at = now() - interval '61 minutes'
          WHERE world_id = '${scope.worldId}'`,
      );
      const before = await simulated();
      await town.clock.advance(RESTED_MS);
      // The first alarm notices the rest. On subsequent returns the read beats that alarm.
      if (index === 0) expect((await town.request("/advance-clock", scope)).status).toBe(200);
      expect(await simulated()).toBe(before);
      // Who they are there, which an act that needs no revision asks first, is no part of that time.
      const who = await post("visitors/state", { remember: false, revision: false }, PERSON);
      expect(who.status, JSON.stringify(who.body)).toBe(200);
      expect(who.body).toHaveProperty("command");
      expect(who.body).not.toHaveProperty("command.partitionRevision");
      expect(await simulated()).toBe(before);
      const pending: unknown[] = [];
      const read = async () => {
        if (path === "private-worlds/list") {
          const { status, body } = await post(path, { ...town.scope, ...fields }, PERSON);
          expect(status, JSON.stringify(body)).toBe(200);
          const worlds = (body as { worlds: { worldId: string; people: string[] | null }[] })
            .worlds;
          const world = worlds.find((entry) => entry.worldId === scope.worldId);
          expect(world).toBeDefined();
          return world?.people === null ? 503 : status;
        }
        const { status, body } = await post(path, fields, PERSON);
        // With more due than one call may do, it says so rather than answer from the world as it was.
        if (status !== 200) pending.push({ status, body });
        return status;
      };
      await expect.poll(read, { timeout: 30_000 }).toBe(200);
      for (const reply of pending)
        expect(reply).toEqual({ status: 503, body: { error: "world_catching_up" } });
      expect(await simulated(), path).toBeGreaterThanOrEqual(before + RESTED_MS - 60_000);
    }
  });
}, 60_000);
