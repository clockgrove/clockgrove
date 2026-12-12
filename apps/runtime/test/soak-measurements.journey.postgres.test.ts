import type { RuntimeMetricPoint } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local qualification tooling has no declaration file.
import { NATIVE_SOAK_MEASURES, startNativeSoak } from "../../../packages/testkit/src/soak/native.mjs";
// @ts-expect-error -- repository-local qualification tooling has no declaration file.
import { validateSoakReport } from "../../../packages/testkit/src/soak/report.mjs";
import { readEcologyMeasurements } from "../src/ecology-measurements.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/soak-measurements.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())("collects a native fixture day from PostgreSQL", () =>
  runNativeWorldOwnerProcess(FILE, "fixture/reference"),
);
it.skipIf(!isNativeWorldOwnerChild())(
  "records scoped native counters, growth and replay-backed ecology in a schema-valid report",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const partitionId = await owner.withSqlClient(async (client) => {
          const result = await client.query(
            "SELECT partition_id FROM clockgrove.partition_states WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4",
            [
              owner.scope.tenantId,
              owner.scope.worldId,
              owner.scope.timelineId,
              owner.scope.spaceId,
            ],
          );
          expect(result.rows).toHaveLength(1);
          return (result.rows[0] as { partition_id: string }).partition_id;
        });
        const scope = { ...owner.scope, partitionId };
        const replayScope = {
          tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
          worldId: decodeOpaqueId(scope.worldId, "WorldId"),
          timelineId: decodeOpaqueId(scope.timelineId, "TimelineId"),
          partitionId: decodeOpaqueId(partitionId, "PartitionId"),
        };
        const authorization = {
          tenantId: replayScope.tenantId,
          principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
          privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
        };
        // Qualification tripwires: 100k operations/day matches the scenario ceiling; 100MB growth
        // bounds runaway evidence. Negative growth permits compaction. These are not capacity promises.
        const envelopes = Object.fromEntries(
          NATIVE_SOAK_MEASURES.map((name: string) => [
            name,
            name.endsWith("Growth")
              ? { minimum: -1_000_000, maximum: 100_000_000 }
              : { minimum: 0, maximum: 100_000 },
          ]),
        );
        envelopes.population = { minimum: 0, maximum: 4 }; // Reference fixture maxPopulation.
        envelopes.unmetNeeds = envelopes.shelterUse = { minimum: 0, maximum: 10000 };
        const options = {
          query: (sql: string, values: readonly unknown[]) =>
            owner.withSqlClient((client) => client.query(sql, values)),
          readEcology: (window: { fromSimulationTime: bigint; throughSequence: bigint }) =>
            owner.withSqlClient((client) =>
              readEcologyMeasurements(client, authorization, replayScope, {
                ...window,
                packHash: owner.world.artifact.contentHash,
              }),
            ),
          scope,
          seed: owner.world.artifact.contentHash,
          route: "off",
          horizonDays: 1,
          envelopes,
          dedicatedDatabase: true,
        };
        await owner.request("/owner-metrics", { scope: owner.scope });
        const collector = await startNativeSoak(options);
        expect(() => collector.report()).toThrow("Missing native soak daily observations");
        await expect(collector.observeDay({ day: 2, metrics: [] })).rejects.toThrow("consecutive");
        const start = owner.world.birth.state.simulationTime;
        const advanced = await owner.submit(
          advanceCommand(owner.world, "native-soak-day", start + 86_400_000n, null, {
            maxInputs: 1024,
            maxEvents: 4096,
          }),
        );
        expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);
        const metrics = (await owner.request("/owner-metrics", { scope: owner.scope }))
          .body as RuntimeMetricPoint[];
        await expect(collector.observeDay({ day: 1, metrics: [] })).rejects.toThrow(
          "Missing native schedule-write",
        );
        await expect(
          collector.observeDay({
            day: 1,
            metrics: metrics.filter(
              (_point, index) =>
                index !==
                metrics.findIndex((candidate) => candidate.name === "command_schedules_written"),
            ),
          }),
        ).rejects.toThrow(/Missing native schedule-write|Incomplete native command/u);
        await expect(
          collector.observeDay({
            day: 1,
            metrics: metrics.map((point) =>
              point.name === "command_events_written"
                ? { ...point, value: point.value + 1 }
                : point,
            ),
          }),
        ).rejects.toThrow("Incomplete native command measurements");
        await collector.observeDay({ day: 1, metrics });
        await expect(collector.observeDay({ day: 1, metrics })).rejects.toThrow("consecutive");
        const report = validateSoakReport(JSON.parse(JSON.stringify(collector.report())));
        expect(report.status).toBe("passed");
        expect(report.samples).toHaveLength(NATIVE_SOAK_MEASURES.length * 3);
        const day = Object.fromEntries(
          report.samples
            .filter((row: { period: { kind: string } }) => row.period.kind === "day")
            .map((row: { measure: string; value: number }) => [row.measure, row.value]),
        );
        expect([
          day.commands,
          day.actorActivations,
          day.noOpHeartbeats,
          day.modelCalls,
          day.toolCalls,
        ]).toEqual([1, 0, 0, 0, 0]);
        expect([day.population, day.foodAvailability, day.unmetNeeds, day.shelterUse]).toEqual([
          3, 4095, 1211, 3333,
        ]);
        expect(day.events).toBe(
          Number(
            await owner.sql(
              "SELECT count(*) FROM clockgrove.events WHERE command_id='native-soak-day'",
            ),
          ),
        );
        const boundaryEvents = Number(
          await owner.sql(
            `SELECT count(*) FROM clockgrove.events WHERE command_id='native-soak-day' AND simulation_time=${start}`,
          ),
        );
        expect(boundaryEvents).toBeGreaterThan(0);
        expect(day.events - boundaryEvents).toBe(
          Number(
            await owner.sql(
              `SELECT count(*) FROM clockgrove.events WHERE command_id='native-soak-day' AND simulation_time>${start}`,
            ),
          ),
        );
        expect(day.eventGrowth).toBe(
          Number(
            await owner.sql(
              "SELECT sum(octet_length(event_bytes)) FROM clockgrove.events WHERE command_id='native-soak-day'",
            ),
          ),
        );
        expect(day.schedules).toBe(
          metrics
            .filter((point) => point.name === "command_schedules_written")
            .reduce((sum, point) => sum + point.value, 0),
        );
        expect(
          report.samples
            .filter((row: { period: { kind: string } }) => row.period.kind !== "day")
            .map((row: { measure: string; value: number }) => row.value),
        ).toEqual([
          ...NATIVE_SOAK_MEASURES.map((name: string) => day[name]),
          ...NATIVE_SOAK_MEASURES.map((name: string) => day[name]),
        ]);
        await expect(startNativeSoak({ ...options, dedicatedDatabase: false })).rejects.toThrow(
          "dedicated database",
        );
      },
      { modelRoutes: false },
    );
  },
);
