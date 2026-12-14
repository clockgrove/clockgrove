import {
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  replayToSequence,
  worldStateHash,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";

import { type RulePassState, recordCommittedRuleFirings } from "../src/rule-firings.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/rule-pass-state.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();
it.skipIf(!parent)("runs daily rule passes on a native owner", () =>
  runNativeWorldOwnerProcess(FILE, "fixture/reference"),
);
it.skipIf(parent)("starts each rule pass from the state the last one reached", async () => {
  await withNativeWorldOwner(async (owner) => {
    const partitionId = await owner.sql(
      "SELECT partition_id FROM clockgrove.timeline_partitions ORDER BY head_sequence DESC LIMIT 1",
    );
    const scope = {
      tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
      worldId: decodeOpaqueId(owner.scope.worldId, "WorldId"),
      timelineId: decodeOpaqueId(owner.scope.timelineId, "TimelineId"),
      partitionId: decodeOpaqueId(partitionId, "PartitionId"),
    };
    const head = async () =>
      BigInt(
        await owner.sql(
          `SELECT head_sequence FROM clockgrove.timeline_partitions WHERE partition_id = '${partitionId}'`,
        ),
      );
    const cursor = async () =>
      BigInt(
        await owner.sql(
          `SELECT covered_sequence FROM clockgrove.rule_pass_cursors WHERE partition_id = '${partitionId}'`,
        ),
      );
    // The owner keeps this between passes, as the space owner does; rule execution is off.
    const reached: { state?: RulePassState } = {};
    const owned = {
      submit: () => Promise.reject(new Error("rule execution is off")),
      reached,
    };
    // Every row any statement of one day's passes returns.
    const passes = (partitionSequence: bigint) =>
      owner.withSqlClient(async (client) => {
        let rows = 0;
        const counting: PostgreSqlClient = {
          query: async (text, values) => {
            const result = await client.query(text, values);
            rows += result.rows.length;
            return result;
          },
        };
        const artifacts = new PostgreSqlArtifactStore(counting);
        const target = { scope, partitionSequence };
        while (
          (await recordCommittedRuleFirings(counting, artifacts, target, owned, false)).continue
        );
        return rows;
      });
    const replayed = (to: bigint, packHash: string) =>
      owner.withSqlClient(async (client) => {
        const authorization = {
          tenantId: scope.tenantId,
          principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
          privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
        };
        const events = new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, authorization),
          JOURNAL_EVENT_REGISTRY,
        );
        const replay = await replayToSequence(authorization, scope, to, packHash, {
          events,
          snapshots: new PostgreSqlSnapshotStore(client),
          artifacts: new PostgreSqlArtifactStore(client),
          birth: new PostgreSqlWorldProvisioningStore(client),
          decodeResource,
        });
        return worldStateHash(replay.state);
      });

    const start = owner.world.birth.state.simulationTime;
    const pastOwnEvents: number[] = [];
    for (let day = 1; day <= 6; day += 1) {
      const from = await cursor().catch(() => 0n);
      const advance = advanceCommand(
        owner.world,
        `rule-day-${day}`,
        start + BigInt(day) * 1000n,
        null,
      );
      expect((await owner.submit(advance)).status).toBe(200);
      const through = await head();
      const rows = await passes(through);
      expect(await cursor()).toBe(through);
      // The kept state is the replayed state at the cursor.
      const kept = reached.state!;
      expect(kept.coveredSequence).toBe(through);
      expect(worldStateHash(kept.state)).toBe(await replayed(through, kept.packHash));
      // The first day's pass has no kept state and replays from the birth.
      if (day > 1) pastOwnEvents.push(rows - Number(through - from));
    }
    // Each day's passes read the day's events plus the same fixed rows, whatever the history.
    expect(new Set(pastOwnEvents).size).toBe(1);
  });
});
