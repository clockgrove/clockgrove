// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: An ecology read past a verified cut reads and counts only the new events, matches a
//   whole-cut read also after a snapshot, refuses a cut it did not return or that belongs to
//   another scope, reader, pack or later window, and refuses a changed or missing event at the cut.
import {
  createPartitionSnapshot,
  JournalReadIntegrityError,
  type RuntimeAuthorizationContext,
  type WorldPartitionScope,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlSnapshotStore,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  type EcologyMeasurementWindow,
  readEcologyCut,
  type VerifiedEcologyCut,
} from "../src/ecology-measurements.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/ecology-cut.postgres.test.ts";

interface PlanNode {
  readonly "Node Type": string;
  readonly "Actual Rows": number;
  readonly "Actual Loops": number;
  readonly "Rows Removed by Filter"?: number;
  readonly "Rows Removed by Index Recheck"?: number;
  readonly Plans?: readonly PlanNode[];
}

/** Journal rows a plan's table scans visited: the rows they kept plus the rows they filtered out. */
function visitedRows(node: PlanNode): number {
  const scan = ["Seq Scan", "Index Scan", "Index Only Scan", "Bitmap Heap Scan"].includes(
    node["Node Type"],
  )
    ? (node["Actual Rows"] +
        (node["Rows Removed by Filter"] ?? 0) +
        (node["Rows Removed by Index Recheck"] ?? 0)) *
      node["Actual Loops"]
    : 0;
  return scan + (node.Plans ?? []).reduce((sum, child) => sum + visitedRows(child), 0);
}
const parent = !isNativeWorldOwnerChild();
it.skipIf(!parent)("reads ecology past a verified cut in a native journal", () =>
  runNativeWorldOwnerProcess(FILE, "fixture/reference"),
);
it.skipIf(parent)("reads each day past the previous cut, chained to its event", async () => {
  await withNativeWorldOwner(async (owner) => {
    const partitionId = await owner.sql(
      "SELECT partition_id FROM clockgrove.timeline_partitions ORDER BY head_sequence DESC LIMIT 1",
    );
    const head = async () =>
      BigInt(
        await owner.sql(
          `SELECT head_sequence FROM clockgrove.timeline_partitions WHERE partition_id = '${partitionId}'`,
        ),
      );
    const scope = {
      tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
      worldId: decodeOpaqueId(owner.scope.worldId, "WorldId"),
      timelineId: decodeOpaqueId(owner.scope.timelineId, "TimelineId"),
      partitionId: decodeOpaqueId(partitionId, "PartitionId"),
    };
    const authorization = {
      tenantId: scope.tenantId,
      principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
      privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
    };
    // Every row any statement of one read returns: the journal pages, the birth and the queries;
    // and the journal rows the event count visits, from its plan on current statistics with index
    // scans preferred, as a large journal would plan it.
    const read = async (
      window: EcologyMeasurementWindow,
      after?: VerifiedEcologyCut,
      reader: RuntimeAuthorizationContext = authorization,
      partition: WorldPartitionScope = scope,
    ) => {
      await owner.sql("ANALYZE clockgrove.journal_events");
      return owner.withSqlClient(async (client) => {
        let rows = 0;
        let counted = 0;
        const counting: PostgreSqlClient = {
          query: async (text, values) => {
            if (text.includes("count(*)::text AS events")) {
              await client.query("SET LOCAL enable_seqscan = off");
              const explained = await client.query(
                `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
                values,
              );
              const plan = Object.values(explained.rows[0] as Record<string, unknown>)[0];
              const parsed = (typeof plan === "string" ? JSON.parse(plan) : plan) as {
                Plan: PlanNode;
              }[];
              counted += visitedRows(parsed[0]!.Plan);
            }
            const result = await client.query(text, values);
            rows += result.rows.length;
            return result;
          },
        };
        return {
          ...(await readEcologyCut(counting, reader, partition, window, after)),
          rows,
          counted,
        };
      });
    };
    const start = owner.world.birth.state.simulationTime;
    const day = async (n: number) => {
      const advance = advanceCommand(
        owner.world,
        `ecology-day-${n}`,
        start + BigInt(n) * 1000n,
        null,
      );
      expect((await owner.submit(advance)).status).toBe(200);
      return {
        fromSimulationTime: start + BigInt(n - 1) * 1000n,
        throughSequence: await head(),
        packHash: owner.world.artifact.contentHash,
      };
    };

    const first = (await read(await day(1))).cut;
    let cut = first;
    const pastOwnEvents: number[] = [];
    const whole: number[] = [];
    const wholeCounted: number[] = [];
    for (let n = 2; n <= 6; n += 1) {
      const window = await day(n);
      const next = await read(window, cut);
      const full = await read(window);
      // The same measurements and state as reading the whole cut from the birth.
      expect(next.measurements).toEqual(full.measurements);
      expect(next.cut).toEqual(full.cut);
      const own = Number(window.throughSequence - cut.throughSequence);
      pastOwnEvents.push(next.rows - own);
      // The event count visits only the day's own events.
      expect(next.counted).toBe(own);
      whole.push(full.rows);
      wholeCounted.push(full.counted);
      cut = next.cut;
    }
    // A day's read costs its own events plus the same fixed rows every day; the whole cut grows.
    expect(new Set(pastOwnEvents).size).toBe(1);
    expect(pastOwnEvents[0]).toBeLessThan(whole[0]!);
    for (let n = 1; n < whole.length; n += 1) {
      expect(whole[n]).toBeGreaterThan(whole[n - 1]!);
      expect(wholeCounted[n]).toBeGreaterThan(wholeCounted[n - 1]!);
    }

    // After a snapshot at the cut, a whole read replays from it: the same measurements and cut
    // as the chained read from the birth.
    await owner.withSqlClient((client) =>
      createPartitionSnapshot(authorization, scope, {
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts: new PostgreSqlArtifactStore(client),
      }),
    );
    expect(Number(await owner.sql("SELECT count(*) FROM clockgrove.snapshots"))).toBeGreaterThan(0);
    {
      const window = await day(7);
      const next = await read(window, cut);
      const full = await read(window);
      expect(next.measurements).toEqual(full.measurements);
      expect(next.cut).toEqual(full.cut);
      cut = next.cut;
    }

    // Only a cut the reader returned, for the same scope, reader and pack, and no later window.
    const window = await day(8);
    const refused = async (attempt: Promise<unknown>, message: RegExp) => {
      const error = await attempt.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RangeError);
      expect((error as RangeError).message).toMatch(message);
    };
    await refused(read(window, { ...cut }), /not returned by readEcologyCut/);
    await refused(read(window, { ...cut, state: first.state }), /not returned by readEcologyCut/);
    const otherReader = {
      ...authorization,
      principalId: decodeOpaqueId("principal-other", "PrincipalId"),
    };
    await refused(read(window, cut, otherReader), /another scope, reader or pack/);
    const otherPack = { ...window, packHash: `sha256:${"1".repeat(64)}` };
    await refused(read(otherPack, cut), /another scope, reader or pack/);
    const otherPartition = {
      ...scope,
      partitionId: decodeOpaqueId("partition-other", "PartitionId"),
    };
    await refused(
      read(window, cut, authorization, otherPartition),
      /another scope, reader or pack/,
    );
    const earlier = { ...window, throughSequence: cut.throughSequence - 1n };
    await refused(read(earlier, cut), /must not end before the verified cut/);

    // The cut's event changes under it: each read past it fails at the chain boundary.
    const anchor = cut.anchor!;
    const rewrite = (from: string, to: string) =>
      owner.sql(`SET session_replication_role = replica; UPDATE clockgrove.events
        SET event_bytes = convert_to(replace(convert_from(event_bytes, 'UTF8'), '${from}', '${to}'), 'UTF8')
        WHERE partition_id = '${partitionId}' AND partition_sequence = ${cut.throughSequence}`);
    const refusal = async () => {
      const error = await read(window, cut).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(JournalReadIntegrityError);
      return (error as JournalReadIntegrityError).reason;
    };
    // Another event, internally consistent, in the verified event's place.
    const otherId = `${anchor.eventId.slice(0, -1)}${anchor.eventId.endsWith("0") ? "1" : "0"}`;
    await rewrite(anchor.eventId, otherId);
    expect(await refusal()).toBe("malformed-event");
    await rewrite(otherId, anchor.eventId);
    // Its payload no longer matches its recorded hash.
    const otherHash = `sha256:${"0".repeat(64)}`;
    await rewrite(anchor.payloadHash, otherHash);
    expect(await refusal()).toBe("payload-hash-mismatch");
    await rewrite(otherHash, anchor.payloadHash);
    expect((await read(window, cut)).measurements).toEqual((await read(window)).measurements);
    // It is missing.
    await owner.sql(`SET session_replication_role = replica; DELETE FROM clockgrove.events
      WHERE partition_id = '${partitionId}' AND partition_sequence = ${cut.throughSequence}`);
    expect(await refusal()).toBe("sequence-gap");
  });
});
