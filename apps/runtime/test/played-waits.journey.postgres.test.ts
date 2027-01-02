// test-tier: 1
// test-seconds: 35
// test-claim: Typed waits save each minute of an hour and a day within the play call trip budgets and wake at nightfall.
// test-reason: The trip count and replay require the guest Worker and the PostgreSQL journal.
import {
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  verifyPartitionReplay,
} from "@clockgrove/application";
import {
  decodeCanonicalNode,
  decodeOpaqueId,
  decodePrivacyCeiling,
  PRIVACY_CATEGORIES,
} from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { hammer as lamp } from "./living-play.js";
import { startWait } from "./played-wait-world.js";
import { truthOf } from "./world-fixture.js";

it("saves each minute within the wait trip budgets", { timeout: 90000 }, async (ctx) => {
  const { call, fixture, world, trips } = await startWait(ctx);
  const { token, world: scope } = (await call("play_start", { entry: "one" })).value;
  const sql = truthOf(fixture! as never);
  const where = "where world_id='" + scope.worldId + "'";
  for (const minutes of [60, 1440]) {
    trips.length = 0;
    const { value } = await call("play_act", { token, action: { kind: "sleep", minutes } });

    expect(value.outcome).toMatchObject({ status: "committed" });
    expect.soft(trips).toHaveLength(1);
    expect.soft(trips[0]).toBeLessThanOrEqual(minutes === 60 ? 20 : 60);
  }
  // The tide and its reaction must land before the process takes another minute.
  expect(
    JSON.parse(
      await sql(
        "select json_agg(event_type order by partition_sequence) from clockgrove.events " +
          where +
          " and simulation_time between 1440*60000 and 1441*60000" +
          " and event_type in ('weather.changed','process.command-attempted')",
      ),
    ),
  ).toEqual([
    "process.command-attempted",
    "weather.changed",
    "weather.changed",
    "process.command-attempted",
  ]);
  const picked = await call("play_act", {
    token,
    action: { kind: "carry", act: "pickup", thingId: lamp },
  });
  expect(picked.value.look.counted).toContainEqual(expect.objectContaining({ id: lamp, count: 2 }));
  const lit = await call("play_act", { token, action: { kind: "light", target: lamp } });
  expect(lit.value.outcome.status).toBe("committed");
  const spent = await call("play_act", { token, action: { kind: "sleep", minutes: 10 } });
  expect(spent.value.outcome).toMatchObject({ status: "committed", roused: "Night falls." });
  expect(spent.value.look.counted).toContainEqual(expect.objectContaining({ id: lamp, count: 0 }));
  const attempts = JSON.parse(
    await sql(
      "select json_agg(payload->'kernelEvent' order by partition_sequence) from clockgrove.events " +
        where +
        " and event_type='process.command-attempted'",
    ),
  );
  // Born at minute one. Two measures burn at minutes 1502 and 1503, then dusk
  // at minute 1510 cuts the final ten-minute wait short.
  expect(attempts).toHaveLength(1509);
  for (const [index, raw] of attempts.entries()) {
    const minute = index + 2;
    const event = decodeCanonicalNode(raw) as { payload: { commandId: string } };
    expect(event).toMatchObject({
      simulationTime: BigInt(minute) * 60000n,
      attribution: {
        effectiveActorId: "process:wick",
        principalId: "steward",
        immediateCauseId: event.payload.commandId,
      },
      payload: {
        processId: "wick",
        nextAt: BigInt(minute + 1) * 60000n,
        refusal:
          minute === 1502 || minute === 1503
            ? null
            : { code: "precondition-failed", path: "payload.when" },
      },
    });
  }
  const client = fixture!.runtime;
  const authorization = {
    tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
    principalId: decodeOpaqueId(world.owner.principalId, "PrincipalId"),
    privacyCeiling: decodePrivacyCeiling({
      version: 1,
      allowedCategories: [...PRIVACY_CATEGORIES],
    }),
  };
  const partitionId = decodeOpaqueId(
    await sql("select partition_id from clockgrove.partition_states " + where),
    "PartitionId",
  );
  const replay = await verifyPartitionReplay(authorization, { ...scope, partitionId }, "exact", {
    events: new JournalRangeReader(
      new PostgreSqlJournalRangeSource(client, authorization),
      JOURNAL_EVENT_REGISTRY,
    ),
    snapshots: new PostgreSqlSnapshotStore(client),
    artifacts: new PostgreSqlArtifactStore(client),
    birth: new PostgreSqlWorldProvisioningStore(client),
    decodeResource,
  });
  expect(replay.mismatches).toEqual([]);
});
