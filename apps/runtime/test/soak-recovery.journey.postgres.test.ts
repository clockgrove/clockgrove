// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5.1
// test-claim: A model-off native fixture soak preserves its midpoint physical hash across owner
//   restart and records complete daily measurements with continued routines
import { decodeCanonicalNode, type RuntimeMetricPoint } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local qualification tooling has no declaration file.
import { NATIVE_SOAK_MEASURES, startNativeSoak } from "../../../packages/testkit/src/soak/native.mjs";
// @ts-expect-error -- repository-local qualification tooling has no declaration file.
import { validateSoakReport } from "../../../packages/testkit/src/soak/report.mjs";
import { readEcologyMeasurements } from "../src/ecology-measurements.js";
import { advanceCommand, stateHash } from "./world-fixture.js";
import {
  inspectNativeWorldOwner,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/soak-recovery.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())("collects a native fixture day across owner restart", () =>
  runNativeWorldOwnerProcess(FILE, "fixture/reference"),
);
it.skipIf(!isNativeWorldOwnerChild())(
  "preserves the midpoint physical hash and measures continued model-off routines after restart",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const partitionId = await owner.sql("SELECT partition_id FROM clockgrove.partition_states");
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
        // Same fixture regression tripwires as the measurement journey, not capacity promises.
        const envelopes = Object.fromEntries(
          NATIVE_SOAK_MEASURES.map((name: string) => [
            name,
            name.endsWith("Growth")
              ? { minimum: -1_000_000, maximum: 100_000_000 }
              : { minimum: 0, maximum: 100_000 },
          ]),
        );
        envelopes.population = { minimum: 0, maximum: 4 }; // Reference fixture population cap.
        envelopes.unmetNeeds = envelopes.shelterUse = { minimum: 0, maximum: 10000 };
        envelopes.modelCalls = envelopes.toolCalls = { minimum: 0, maximum: 0 };
        const storageCut = async (client: PostgreSqlClient) => {
          const relations =
            await client.query(`SELECT 'table' AS kind, pg_table_size(relid)::text AS bytes
            FROM pg_statio_user_tables WHERE schemaname='clockgrove'
            UNION ALL SELECT 'index', pg_total_relation_size(indexrelid)::text
            FROM pg_statio_user_indexes WHERE schemaname='clockgrove'`);
          const rows = relations.rows as { kind: string; bytes: string }[];
          return {
            indexGrowth: rows
              .filter((row) => row.kind === "index")
              .reduce((n, row) => n + Number(row.bytes), 0),
            storageGrowth: rows.reduce((n, row) => n + Number(row.bytes), 0),
          };
        };
        const storageCuts: Awaited<ReturnType<typeof storageCut>>[] = [];
        await owner.request("/owner-metrics", { scope: owner.scope });
        await owner.stop();
        await owner.withSqlClient(async (client) => {
          // Physical relation sizes need idle writers and independent heap/TOAST maintenance.
          const relations = await client.query(`SELECT
            format('ALTER TABLE %I.%I SET (autovacuum_enabled=false%s)', n.nspname, c.relname,
              CASE WHEN c.reltoastrelid=0 THEN '' ELSE ', toast.autovacuum_enabled=false' END) AS configure,
            format('VACUUM %I.%I', n.nspname, c.relname) AS vacuum
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='clockgrove' AND c.relkind='r' ORDER BY c.oid`);
          const commands = relations.rows as { configure: string; vacuum: string }[];
          for (const command of commands) await client.query(command.configure);
          for (const command of commands) await client.query(command.vacuum);
        });
        const collector = await startNativeSoak({
          query: (sql: string, values: readonly unknown[]) =>
            owner.withSqlClient(async (client) => {
              storageCuts.push(await storageCut(client));
              return client.query(sql, values);
            }),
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
        });
        const start = owner.world.birth.state.simulationTime;
        const midpoint = start + 43_200_000n; // One day's midpoint, not a year-continuity substitute.
        const metrics: RuntimeMetricPoint[] = [];
        let scheduleWrites = 0;
        const advance = async (commandId: string, to: bigint) => {
          const response = await owner.submit(
            advanceCommand(owner.world, commandId, to, null, {
              maxInputs: 1024,
              maxEvents: 4096,
            }),
          );
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          expect(
            await owner.sql("SELECT continuation IS NULL FROM clockgrove.partition_states"),
          ).toBe("t");
          metrics.push(
            ...((await owner.request("/owner-metrics", { scope: owner.scope }))
              .body as RuntimeMetricPoint[]),
          );
          // Capture each command before the next advance can overwrite its scheduled_by marker.
          scheduleWrites += Number(
            await owner.sql(`SELECT
            count(*) FILTER (WHERE scheduled_by_command_id='${commandId}') +
            count(*) FILTER (WHERE completed_by_command_id='${commandId}')
            FROM clockgrove.partition_schedules`),
          );
        };
        await owner.start();
        await advance("soak-before-restart", midpoint);
        const before = await inspectNativeWorldOwner(owner);
        const hash = await owner.sql("SELECT state_hash FROM clockgrove.partition_states");
        expect(await stateHash(before.partition.document.state)).toBe(hash);
        await owner.replace(false);
        const recovered = await inspectNativeWorldOwner(owner);
        expect(await owner.sql("SELECT state_hash FROM clockgrove.partition_states")).toBe(hash);
        expect(await stateHash(recovered.partition.document.state)).toBe(hash);
        expect(recovered.partition.document).toEqual(before.partition.document);
        await advance("soak-after-restart", start + 86_400_000n);
        await owner.stop();
        await collector.observeDay({ day: 1, metrics });
        const report = validateSoakReport(JSON.parse(JSON.stringify(collector.report())));
        expect(report.status).toBe("passed");
        expect(report.breaches).toEqual([]);
        expect(report.samples).toHaveLength(NATIVE_SOAK_MEASURES.length * 3);
        const daily = report.samples.filter(
          (row: { period: { kind: string } }) => row.period.kind === "day",
        );
        const day = Object.fromEntries(
          daily.map((row: { measure: string; value: number }) => [row.measure, row.value]),
        );
        expect([
          day.commands,
          day.actorActivations,
          day.noOpHeartbeats,
          day.modelCalls,
          day.toolCalls,
        ]).toEqual([2, 0, 0, 0, 0]);
        expect([day.population, day.foodAvailability, day.unmetNeeds, day.shelterUse]).toEqual([
          3, 4095, 1211, 3333,
        ]);
        expect(day.events).toBe(
          Number(
            await owner.sql(
              "SELECT count(*) FROM clockgrove.events WHERE command_id IN ('soak-before-restart','soak-after-restart')",
            ),
          ),
        );
        expect(day.eventGrowth).toBe(
          Number(
            await owner.sql(
              "SELECT sum(octet_length(event_bytes)) FROM clockgrove.events WHERE command_id IN ('soak-before-restart','soak-after-restart')",
            ),
          ),
        );
        expect(day.schedules).toBe(scheduleWrites);
        expect(scheduleWrites).toBeGreaterThan(0);
        expect(day.artifactGrowth).toBe(0);
        for (const measure of ["indexGrowth", "storageGrowth"] as const)
          expect(day[measure]).toBe(storageCuts[1]![measure] - storageCuts[0]![measure]);
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id IN ('soak-before-restart','soak-after-restart') AND status='committed'",
          ),
        ).toBe("2");
        // Independent two-step kernel audit: these actors select new routines at the day boundary.
        const resumedRoutines = await owner.withSqlClient((client) =>
          client.query(
            `SELECT payload->'kernelEvent' AS event,
                  simulation_time::text AS time FROM clockgrove.events
            WHERE command_id='soak-after-restart' AND event_type='routine.selected'
              AND simulation_time>$1 ORDER BY partition_sequence`,
            [midpoint.toString()],
          ),
        );
        const routineRows = (resumedRoutines.rows as { event: unknown; time: string }[])
          .map((row) => {
            const event = decodeCanonicalNode(row.event) as { payload: { objectId: string } };
            return { actor: event.payload.objectId, time: row.time };
          })
          .sort(
            (left, right) =>
              left.actor.localeCompare(right.actor) || left.time.localeCompare(right.time),
          );
        expect(routineRows).toEqual([
          { actor: "fixture.dependent", time: (start + 86_400_000n).toString() },
          { actor: "fixture.keeper", time: (start + 86_400_000n).toString() },
        ]);
        for (const kind of ["month", "year"])
          expect(
            report.samples
              .filter((row: { period: { kind: string } }) => row.period.kind === kind)
              .map((row: { measure: string; value: number }) => [row.measure, row.value]),
          ).toEqual(
            daily.map((row: { measure: string; value: number }) => [row.measure, row.value]),
          );
      },
      { modelRoutes: false },
    );
  },
);
