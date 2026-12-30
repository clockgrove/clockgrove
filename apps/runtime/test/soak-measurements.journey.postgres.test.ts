// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A native reference fixture day records scoped durable counters, actual schedule
//   mutations, PostgreSQL storage growth and replay-backed ecology in a validated soak report
import { type RuntimeMetricPoint, runConsolidationStep } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { consolidationJobId } from "@clockgrove/kernel";
import { PostgreSqlArtifactStore, type PostgreSqlClient } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local qualification tooling has no declaration file.
import { NATIVE_SOAK_MEASURES, startNativeSoak } from "../../../packages/testkit/src/soak/native.mjs";
// @ts-expect-error -- repository-local qualification tooling has no declaration file.
import { validateSoakReport } from "../../../packages/testkit/src/soak/report.mjs";
import { readEcologyMeasurements } from "../src/ecology-measurements.js";
import { advanceCommand, fixtureConsolidation } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

import { settleNativeSoak } from "./world-owner/native-soak-modes.js";

const FILE = "apps/runtime/test/soak-measurements.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())("collects a native fixture day from PostgreSQL", () =>
  runNativeWorldOwnerProcess(FILE, "fixture/reference"),
);
it.skipIf(!isNativeWorldOwnerChild())(
  "records native measurements with reconciled command families and persisted schedule writes",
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
        const storageCut = async (client: PostgreSqlClient) => {
          // Enumerate heap/TOAST bytes and individual indexes independently of the collector's
          // pg_class totals. All ordinary tables in this dedicated database belong to clockgrove.
          const relations = await client.query(
            `SELECT 'table' AS kind, pg_table_size(relid)::text AS bytes
                 FROM pg_statio_user_tables WHERE schemaname='clockgrove'
               UNION ALL
               SELECT 'index', pg_total_relation_size(indexrelid)::text
                 FROM pg_statio_user_indexes WHERE schemaname='clockgrove'`,
          );
          const artifacts = await client.query(
            `SELECT byte_length::text AS bytes FROM clockgrove.artifact_references
                WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4`,
            [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
          );
          const rows = relations.rows as { kind: string; bytes: string }[];
          return {
            indexGrowth: rows
              .filter((row) => row.kind === "index")
              .reduce((sum, row) => sum + Number(row.bytes), 0),
            storageGrowth: rows.reduce((sum, row) => sum + Number(row.bytes), 0),
            artifactGrowth: (artifacts.rows as { bytes: string }[]).reduce(
              (sum, row) => sum + Number(row.bytes),
              0,
            ),
          };
        };
        const storageCuts: Awaited<ReturnType<typeof storageCut>>[] = [];
        const options = {
          query: (sql: string, values: readonly unknown[]) =>
            owner.withSqlClient(async (client) => {
              try {
                const independent = await storageCut(client);
                const result = await client.query(sql, values);
                storageCuts.push(independent);
                return result;
              } catch (error) {
                const code = (error as { code?: string }).code ?? "unknown";
                throw new Error(`Native soak snapshot query failed (SQLSTATE ${code})`, {
                  cause: error,
                });
              }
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
        };
        await owner.request("/owner-metrics", { scope: owner.scope });
        await owner.stop();
        await owner.withSqlClient(async (client) => {
          // TOAST autovacuum is independent of parent locks. Pause fixture maintenance,
          // then vacuum each table to finish existing maintenance before the baseline.
          const relations = await client.query(`SELECT
            format('ALTER TABLE %I.%I SET (autovacuum_enabled=false%s)',
              n.nspname, c.relname,
              CASE WHEN c.reltoastrelid=0 THEN '' ELSE ', toast.autovacuum_enabled=false' END)
              AS configure,
            format('VACUUM %I.%I', n.nspname, c.relname) AS vacuum
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='clockgrove' AND c.relkind='r' ORDER BY c.oid`);
          const commands = relations.rows as { configure: string; vacuum: string }[];
          for (const command of commands) await client.query(command.configure);
          for (const command of commands) await client.query(command.vacuum);
        });
        const collector = await startNativeSoak(options);
        expect(() => collector.report()).toThrow("Missing native soak daily observations");
        await expect(collector.observeDay({ day: 2, metrics: [] })).rejects.toThrow("consecutive");
        const artifactBytes = new TextEncoder().encode("native-soak-growth");
        await owner.withSqlClient((client) =>
          new PostgreSqlArtifactStore(client).put(authorization, {
            ...replayScope,
            spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
            artifactId: decodeOpaqueId("native-soak-growth", "ArtifactId"),
            bytes: artifactBytes,
            mediaType: "text/plain",
            privacyClass: "public_scene",
            retentionClass: "durable",
          }),
        );
        const start = owner.world.birth.state.simulationTime;
        await owner.start();
        const advanced = await owner.submit(
          advanceCommand(owner.world, "native-soak-day", start + 86_400_000n, null, {
            maxInputs: 1024,
            maxEvents: 4096,
          }),
        );
        expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);
        const metrics = (await owner.request("/owner-metrics", { scope: owner.scope }))
          .body as RuntimeMetricPoint[];
        await owner.stop();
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
        await expect(
          collector.observeDay({
            day: 1,
            metrics: metrics.map((point) =>
              point.name === "command_schedules_written"
                ? { ...point, label: "autonomous" }
                : point,
            ),
          }),
        ).rejects.toThrow("Incomplete native command measurements");
        // Maintenance may allocate relation forks between daily cuts; it must not race either reader.
        await owner.sql("VACUUM clockgrove.partition_states");
        await collector.observeDay({ day: 1, metrics });
        await expect(collector.observeDay({ day: 1, metrics })).rejects.toThrow("consecutive");
        const beforeStorage = storageCuts[0] as (typeof storageCuts)[number];
        const afterStorage = storageCuts.at(-1) as (typeof storageCuts)[number];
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
        for (const measure of ["indexGrowth", "storageGrowth", "artifactGrowth"] as const)
          expect(day[measure], measure).toBe(afterStorage[measure] - beforeStorage[measure]);
        expect(day.artifactGrowth).toBe(artifactBytes.byteLength);
        expect(
          report.samples
            .filter((row: { period: { kind: string } }) => row.period.kind === "day")
            .map((row: { measure: string; unit: string }) => [row.measure, row.unit]),
        ).toEqual([
          ["commands", "count"],
          ["events", "count"],
          ["actorActivations", "count"],
          ["noOpHeartbeats", "count"],
          ["modelCalls", "count"],
          ["toolCalls", "count"],
          ["schedules", "count"],
          ["eventGrowth", "bytes"],
          ["indexGrowth", "postgres-schema-bytes"],
          ["artifactGrowth", "bytes"],
          ["storageGrowth", "postgres-schema-bytes"],
          ["population", "count"],
          ["foodAvailability", "count"],
          ["unmetNeeds", "basis-points"],
          ["shelterUse", "basis-points"],
        ]);
        const persistedScheduleWrites = Number(
          await owner.sql(
            `SELECT count(*) FILTER (WHERE scheduled_by_command_id='native-soak-day')
                  + count(*) FILTER (WHERE completed_by_command_id='native-soak-day')
               FROM clockgrove.partition_schedules`,
          ),
        );
        expect(persistedScheduleWrites).toBeGreaterThan(0);
        expect(day.schedules).toBe(persistedScheduleWrites);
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
        await owner.withSqlClient(async (client) => {
          const ports = fixtureConsolidation(client);
          const scope = { ...owner.scope, actorId: "fixture.keeper" };
          const opened = await ports.store.open({
            scope,
            consolidationId: consolidationJobId(scope.worldId, scope.timelineId, scope.actorId, 1),
            slot: 1,
            simulationTime: Number(start + 86_400_000n),
            policyVersion: ports.policy.policyVersion,
            reserveMicrousd: ports.policy.jobCeilingMicrousd,
            dailyBudgetMicrousd: ports.policy.dailyBudgetMicrousd,
          });
          if (opened.status !== "opened") throw new Error(opened.status);
          const id = opened.job.consolidationId;
          for (let step = 0; step < 2; step++) await runConsolidationStep(ports, scope, id);
          const job = (await ports.store.read(scope, id))!;
          expect(await ports.store.fail(job, "commit", "consolidation-manifest-changed")).toBe(
            true,
          );
        });
        await owner.replace({ consolidation: true });
        await expect(settleNativeSoak(owner)).rejects.toThrow("call count is unproven");
      },
      { modelRoutes: false },
    );
  },
);
