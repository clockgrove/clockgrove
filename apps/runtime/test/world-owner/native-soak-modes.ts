import assert from "node:assert/strict";
import {
  canonicalBytes,
  decodeCanonicalNode,
  encodeCanonicalNode,
  type RuntimeMetricPoint,
} from "@clockgrove/application";
import { sha256Hex } from "@clockgrove/kernel";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { advanceCommand, publicState, stateHash } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";

const DAY = 86_400_000n;

/** Native equivalents of the scenario collector's alternate command boundary plans. */
export async function runNativeSoakModes(
  owner: NativeWorldOwner,
  horizonDays: number,
  arrive: (owner: NativeWorldOwner, day: number, metrics: RuntimeMetricPoint[]) => Promise<void>,
  deadline: number,
) {
  const policy = (path: string) => {
    const bytes = owner.world.source.resources[path];
    assert.ok(bytes, `Missing control policy ${path}`);
    return decodeResource(bytes, path) as Record<string, unknown>;
  };
  const learning = policy("policies/belief.json").learning;
  const relationships = policy("policies/relationship.json").relationships;
  assert.equal(learning, "off");
  assert.equal(relationships, "off");
  const provenance = {
    pack: owner.packName,
    artifactHash: owner.world.artifact.contentHash,
    policies: { learning, relationships },
  };
  const durations: Record<string, number[]> = {};
  const runs: {
    name: string;
    hash: string;
    boundaries: number[];
    state: ReturnType<typeof encodeCanonicalNode>;
  }[] = [];
  for (const name of ["continuous", "catch-up", "fast-forward"]) {
    await owner.reset();
    const arrivals = [100, 200, 300].filter((day) => day < horizonDays);
    const boundaries = new Set([...arrivals, horizonDays]);
    if (name === "continuous") {
      for (let day = 1; day <= horizonDays; day++) boundaries.add(day);
    } else if (name === "catch-up") {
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
          return String((result.rows[0] as { unfinished: boolean }).unfinished);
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
      await settleNativeSoak(owner);
      const duration = performance.now() - started;
      durations[name]![day - 1] = duration;
      assert.ok(duration > 0);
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
        decodeCanonicalNode(
          (result.rows[0] as { document: Parameters<typeof decodeCanonicalNode>[0] }).document,
        ) as { state: Parameters<typeof stateHash>[0] }
      ).state;
    });
    runs.push({
      name,
      hash: await nativeSoakSemanticHash(state),
      boundaries: ordered,
      state: encodeCanonicalNode(publicState(state)),
    });
  }
  await owner.reset();
  return {
    basis: "authored learning-off native continuous control",
    provenance,
    durations,
    runs,
  };
}

/** Same durable terminal cut as NativeScenarioDriver.settle; discovery alone is insufficient. */
export async function settleNativeSoak(owner: NativeWorldOwner) {
  const response = await owner.request(
    `/scene/perception-passes?${new URLSearchParams(owner.scope)}&consolidation`,
    null,
  );
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const deadline = performance.now() + 30_000;
  for (;;) {
    const pending = await owner.withSqlClient(async (client) =>
      client.query(
        `SELECT consolidation_id FROM clockgrove.consolidation_jobs
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4
       AND state IN ('requested','manifested','decided') LIMIT 1`,
        [owner.scope.tenantId, owner.scope.worldId, owner.scope.timelineId, owner.scope.spaceId],
      ),
    );
    if (pending.rows.length === 0) return;
    assert.ok(performance.now() < deadline, "Native consolidation failed to reach a terminal cut");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Command boundary plans differ in revision only, as in scenario.mjs and autonomous-parity.ts. */
export async function nativeSoakSemanticHash(state: Parameters<typeof stateHash>[0]) {
  const { revision: _revision, ...physical } = publicState(state);
  return sha256Hex(canonicalBytes(physical));
}
