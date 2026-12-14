import { JournalReadIntegrityError } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { PostgreSqlClient } from "@clockgrove/persistence";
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
    // Every row any statement of one read returns: the journal pages, the birth and the queries.
    const read = (window: EcologyMeasurementWindow, after?: VerifiedEcologyCut) =>
      owner.withSqlClient(async (client) => {
        let rows = 0;
        const counting: PostgreSqlClient = {
          query: async (text, values) => {
            const result = await client.query(text, values);
            rows += result.rows.length;
            return result;
          },
        };
        return { ...(await readEcologyCut(counting, authorization, scope, window, after)), rows };
      });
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

    let cut = (await read(await day(1))).cut;
    const pastOwnEvents: number[] = [];
    const whole: number[] = [];
    for (let n = 2; n <= 6; n += 1) {
      const window = await day(n);
      const next = await read(window, cut);
      const full = await read(window);
      // The same measurements and state as reading the whole cut from the birth.
      expect(next.measurements).toEqual(full.measurements);
      expect(next.cut).toEqual(full.cut);
      pastOwnEvents.push(next.rows - Number(window.throughSequence - cut.throughSequence));
      whole.push(full.rows);
      cut = next.cut;
    }
    // A day's read costs its own events plus the same fixed rows every day; the whole cut grows.
    expect(new Set(pastOwnEvents).size).toBe(1);
    expect(pastOwnEvents[0]).toBeLessThan(whole[0]!);
    for (let n = 1; n < whole.length; n += 1) expect(whole[n]).toBeGreaterThan(whole[n - 1]!);

    // The cut's event changes under it: each read past it fails at the chain boundary.
    const window = await day(7);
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
