// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Each post-commit rule pass starts from the state the owner's last pass reached, so a
//   day's passes read that day's events, not the history, and replays when another writer moved the
//   cursor past that state. A pass over a world without rules keeps following the world, and one goes on
//   past whatever an undo took back. An undo while a pass works leaves it nothing to record or to run, and
//   a firing that waited since before the act runs again.
import {
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  type RuleFiringCommand,
  RuleFiringTakenBackError,
  replayToSequence,
  worldStateHash,
} from "@clockgrove/application";
import { decodeOpaqueId, decodeRuleFiringId, encodeCanonicalNode } from "@clockgrove/contracts";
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
import type { RuntimeScope } from "../src/types.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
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
    // Another owner of the same partition, with its own kept state.
    const other = {
      submit: () => Promise.reject(new Error("rule execution is off")),
      reached: {} as { state?: RulePassState },
    };
    let ruleless = false;
    // Every row any statement of one day's passes returns.
    const passes = (partitionSequence: bigint, by: typeof owned = owned) =>
      owner.withSqlClient(async (client) => {
        let rows = 0;
        const counting: PostgreSqlClient = {
          query: async (text, values) => {
            if (ruleless && JSON.stringify(values?.[1]) === '["rules"]') return { rows: [] };
            const result = await client.query(text, values);
            rows += result.rows.length;
            return result;
          },
        };
        const artifacts = new PostgreSqlArtifactStore(counting);
        const target = { scope, partitionSequence };
        while ((await recordCommittedRuleFirings(counting, artifacts, target, by, false)).continue);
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
        // The fixture birth carries private cognition that must never reach the rule cursor.
        const { scriptedCognition, ...physical } = replay.state;
        expect(scriptedCognition).toEqual(owner.world.birth.state.scriptedCognition);
        return { physical, hash: worldStateHash(replay.state) };
      });

    const start = owner.world.birth.state.simulationTime;
    const pastOwnEvents: number[] = [];
    let afterOtherWriter = 0;
    for (let day = 1; day <= 7; day += 1) {
      const from = await cursor().catch(() => 0n);
      const advance = advanceCommand(
        owner.world,
        `rule-day-${day}`,
        start + BigInt(day) * 1000n,
        null,
      );
      expect((await owner.submit(advance)).status).toBe(200);
      const through = await head();
      if (day === 4) {
        // Another writer records day 4's passes: this owner's kept state is now behind the cursor.
        await passes(through, other);
        expect(await cursor()).toBe(through);
        expect(reached.state!.coveredSequence).toBeLessThan(through);
        continue;
      }
      const rows = await passes(through);
      expect(await cursor()).toBe(through);
      // The kept state is the replayed state at the cursor.
      const kept = reached.state!;
      expect(kept.coveredSequence).toBe(through);
      const { physical, hash } = await replayed(through, kept.packHash);
      expect(kept.state).toEqual(physical);
      expect(worldStateHash(kept.state)).toBe(hash);
      // The first day's pass has no kept state and replays from the birth; so does the pass after
      // the other writer moved the cursor past the kept state.
      if (day === 5) afterOtherWriter = rows - Number(through - from);
      else if (day > 1) pastOwnEvents.push(rows - Number(through - from));
    }
    // While no rule is installed, as after a creator removes the last, passes still follow the world.
    await owner.submit(advanceCommand(owner.world, "ruleless-day", start + 8000n, null));
    ruleless = true;
    const bare = await head();
    await passes(bare);
    expect(reached.state!.coveredSequence).toBe(bare);
    const rulelessReplay = await replayed(bare, reached.state!.packHash);
    expect(reached.state!.state).toEqual(rulelessReplay.physical);
    expect(worldStateHash(reached.state!.state)).toBe(rulelessReplay.hash);
    // An undo may take back more than a pass reads at once: the cursor goes on past it.
    const beyond = bare + 2_500n;
    await owner.sql(`INSERT INTO clockgrove.undo_lines (tenant_id, world_id, timeline_id)
        VALUES ('${scope.tenantId}', '${scope.worldId}', '${scope.timelineId}');
      INSERT INTO clockgrove.taken_back (tenant_id, world_id, timeline_id, partition_id, after_sequence, through_sequence)
        VALUES ('${scope.tenantId}', '${scope.worldId}', '${scope.timelineId}', '${partitionId}', ${bare}, ${beyond});
      UPDATE clockgrove.timeline_partitions SET head_sequence = ${beyond} WHERE partition_id = '${partitionId}'`);
    await passes(beyond);
    expect(await cursor()).toBe(beyond);
    // An undo while a pass works leaves it nothing to record: not where it got to, nor what it reached.
    await owner.submit(advanceCommand(owner.world, "undone-day", start + 9000n, null));
    const last = await head();
    const undone = `UPDATE clockgrove.undo_lines SET line = line + 1 WHERE timeline_id = '${scope.timelineId}'`;
    const { state: kept } = reached;
    await owner.withSqlClient(async (client) => {
      let undos = 0;
      const undoing: PostgreSqlClient = {
        query: async (text, values) => {
          const read = await client.query(text, values);
          if (text.includes("clockgrove.rule_pass_cursors AS at")) {
            await owner.sql(undone);
            undos += 1;
          }
          return read;
        },
      };
      const artifacts = new PostgreSqlArtifactStore(undoing);
      const target = { scope, partitionSequence: last };
      expect(await recordCommittedRuleFirings(undoing, artifacts, target, owned, false)).toEqual({
        continue: false,
      });
      expect(undos).toBe(1);
    });
    expect(await cursor()).toBe(beyond);
    expect(reached.state).toBe(kept);
    // Nor does a firing that went back with its act run its command.
    const spaceId = decodeOpaqueId(owner.scope.spaceId, "SpaceId");
    await owner.withSqlClient(async (client) => {
      const firing = {
        firingId: decodeRuleFiringId(`rule-firing:${"a".repeat(64)}`),
        triggerCommandId: decodeOpaqueId("undone-day", "CommandId"),
        commandType: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 3000 },
      };
      await expect(
        new PostgreSqlCommandOwner(client).submitRule({ ...scope, spaceId }, firing),
      ).rejects.toThrow(RuleFiringTakenBackError);
    });
    expect(await head()).toBe(last);
    await passes(last);
    expect(await cursor()).toBe(last);
    // One that waited since before the act runs its command anew when the first run went back with the act.
    const at = `timeline_id = '${scope.timelineId}'`;
    const waiting = `rule-firing:${"b".repeat(64)}`;
    const intent = {
      commandType: "world.weather.set",
      command: encodeCanonicalNode({ schemaVersion: 2, rainIntensity: 1234 }),
    };
    await owner.sql(`INSERT INTO clockgrove.rule_firings (tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id, rule_version,
        trigger_command_id, simulation_time, depth, trigger, evidence, intent, command_id, disposition, principal_id)
      VALUES ('${scope.tenantId}', '${scope.worldId}', '${scope.timelineId}', '${partitionId}', '${waiting}', 'fixture.waiting', 1,
        'undone-day', 1, 1, '{}', '{"evaluation": "{}"}', '${JSON.stringify(intent)}', 'trusted:rule:${"b".repeat(64)}', 'pending',
        'system:world:${scope.worldId}')`);
    await owner.submit(advanceCommand(owner.world, "act-day", start + 10_000n, null));
    let undos = 0;
    await owner.withSqlClient(async (client) => {
      const by = {
        submit: (space: RuntimeScope, firing: RuleFiringCommand) =>
          new PostgreSqlCommandOwner(client).submitRule(space, firing),
        beforeSettle: async () => {
          if (undos++ > 0) return;
          const [tenantId, principalId] = (
            await owner.sql(`SELECT tenant_id || ' ' || principal_id FROM clockgrove.undo_points
              WHERE ${at} AND command_id = 'act-day'`)
          ).split(" ");
          const opened = { tenantId, timelineId: scope.timelineId, route: { partitionId } };
          await owner.sql(`SET app.tenant_id = '${tenantId}'; SET app.principal_id = '${principalId}';
            SET app.journal_command = '${JSON.stringify({ ...opened, commandId: "undo" })}';
            SELECT clockgrove.take_back('{"kind": "undo"}', false)`);
        },
      };
      const pass = async () =>
        recordCommittedRuleFirings(
          client,
          new PostgreSqlArtifactStore(client),
          { scope, partitionSequence: await head() },
          by,
        );
      expect(await pass()).toEqual({ continue: true });
      while ((await pass()).continue);
    });
    expect(undos).toBeGreaterThan(1);
    expect(
      await owner.sql(`SELECT string_agg((f.firing_id <> '${waiting}') || ' ' || f.disposition, ' ')
        FROM clockgrove.rule_firings f JOIN clockgrove.events e USING (tenant_id, command_id)
        WHERE f.rule_id = 'fixture.waiting' AND e.event_type = 'weather.changed'`),
    ).toBe("true committed");
    // Each day's passes read the day's events plus the same fixed rows, whatever the history.
    expect(new Set(pastOwnEvents).size).toBe(1);
    expect(afterOtherWriter).toBeGreaterThan(pastOwnEvents[0]!);
  });
});
