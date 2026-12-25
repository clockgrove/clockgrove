// test-tier: 1
// test-seconds: 15
// test-claim: Whoever comes back to a private world that rested and looks, or reads its map, is answered only once the time it rested has been lived through.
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
    const simulated = async () =>
      Number(
        await town.sql(
          `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id = '${scope.worldId}'`,
        ),
      );
    for (const path of ["visitors/look", "visitors/map"]) {
      // Nobody has been there for an hour, so the alarm that falls due next rests.
      await town.sql(
        `SET session_replication_role = replica;
         UPDATE clockgrove_birth.kept_worlds SET played_at = now() - interval '61 minutes';
         UPDATE clockgrove.authority_decisions SET decided_at = now() - interval '61 minutes'
          WHERE world_id = '${scope.worldId}'`,
      );
      const before = await simulated();
      await town.clock.advance(RESTED_MS);
      expect(await simulated()).toBe(before);
      const read = async () => {
        const { status, body } = await post(path, {}, PERSON);
        // With more due than one call may do, it says so rather than answer from the world as it was.
        if (status !== 200)
          expect({ status, body }).toEqual({ status: 503, body: { error: "world_catching_up" } });
        return status;
      };
      await expect.poll(read, { timeout: 30_000 }).toBe(200);
      expect(await simulated(), path).toBeGreaterThanOrEqual(before + RESTED_MS - 60_000);
    }
  });
}, 60_000);
