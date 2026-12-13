import assert from "node:assert/strict";
import { decodeCanonicalNode, type RuntimeMetricPoint } from "@clockgrove/application";
import { advanceCommand, stateHash } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";

const DAY = 86_400_000n;

/** Native equivalents of the scenario collector's alternate command boundary plans. */
export async function runNativeSoakModes(
  owner: NativeWorldOwner,
  horizonDays: number,
  arrive: (owner: NativeWorldOwner, day: number, metrics: RuntimeMetricPoint[]) => Promise<void>,
  deadline: number,
) {
  const durations: Record<string, number[]> = {};
  const runs: { name: string; hash: string; boundaries: number[] }[] = [];
  for (const name of ["catch-up", "fast-forward"]) {
    await owner.reset();
    const arrivals = [100, 200, 300].filter((day) => day < horizonDays);
    const boundaries = new Set([...arrivals, horizonDays]);
    if (name === "catch-up") {
      if (horizonDays > 1 && horizonDays <= 30) boundaries.add(1);
      for (let day = 30; day < horizonDays; day += 30) boundaries.add(day);
    }
    durations[name] = Array.from({ length: horizonDays }, () => 0);
    const ordered = [...boundaries].sort((a, b) => a - b);
    for (const day of ordered) {
      assert.ok(performance.now() < deadline, "Native route deadline exceeded");
      const started = performance.now();
      const target = owner.world.birth.state.simulationTime + BigInt(day) * DAY;
      const command = advanceCommand(owner.world, `soak-mode-${name}-${day}`, target, null, {
        maxInputs: 1024,
        maxEvents: 4096,
      });
      const response = await owner.submit(command);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      for (let chunk = 0; ; chunk++) {
        assert.ok(performance.now() < deadline, "Native route deadline exceeded");
        const unfinished = await owner.withSqlClient(async (client) => {
          const result = await client.query(
            "SELECT continuation IS NOT NULL AS unfinished FROM clockgrove.partition_states WHERE timeline_id=$1 AND partition_id=$2",
            [
              owner.scope.timelineId,
              `${owner.world.birth.world.partitionId}:${owner.scope.spaceId}`,
            ],
          );
          assert.equal(result.rows.length, 1);
          return String(result.rows[0].unfinished);
        });
        if (unfinished === "false") break;
        // Same qualification fuse as the daily continuous run; never truncate an unfinished span.
        assert.ok(chunk < 4096, "Native mode continuation limit exceeded");
        const resumed = await owner.request("/resume", {
          ...owner.scope,
          commandId: `soak-mode-${name}-${day}-${chunk}`,
        });
        assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      }
      durations[name][day - 1] = performance.now() - started;
      assert.ok(durations[name][day - 1] > 0);
      assert.ok(performance.now() < deadline, "Native route deadline exceeded");
      if (arrivals.includes(day)) await arrive(owner, day, []);
    }
    const state = await owner.withSqlClient(async (client) => {
      const result = await client.query(
        "SELECT document FROM clockgrove.partition_states WHERE timeline_id=$1 AND space_id=$2",
        [owner.scope.timelineId, owner.scope.spaceId],
      );
      assert.equal(result.rows.length, 1);
      return (
        decodeCanonicalNode(result.rows[0].document) as { state: Parameters<typeof stateHash>[0] }
      ).state;
    });
    runs.push({ name, hash: await stateHash(state), boundaries: ordered });
  }
  await owner.reset();
  return { durations, runs };
}
