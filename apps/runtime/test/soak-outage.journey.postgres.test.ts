// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6.1
// test-claim: A native reference fixture day records scripted provider failure and recovery while
//   physical routines continue in a schema-valid soak report
import { decodeCanonicalNode, type RuntimeMetricPoint } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local qualification tooling has no declaration file.
import { NATIVE_SOAK_MEASURES, startNativeSoak } from "../../../packages/testkit/src/soak/native.mjs";
// @ts-expect-error -- repository-local qualification tooling has no declaration file.
import { validateSoakReport } from "../../../packages/testkit/src/soak/report.mjs";
import { readEcologyMeasurements } from "../src/ecology-measurements.js";
import { configurePolicyWake, grantPolicyAccess } from "./policy-wake-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/soak-outage.journey.postgres.test.ts";
const ACTOR = "fixture.keeper";
it.skipIf(isNativeWorldOwnerChild())(
  "collects a native fixture day across a scripted-provider outage",
  () => runNativeWorldOwnerProcess(FILE, "fixture/reference", { prepare: grantPolicyAccess }),
);
it.skipIf(!isNativeWorldOwnerChild())(
  "continues physical routines during provider failure and resumes measured actor cognition",
  async () => {
    await expect(
      withNativeWorldOwner(
        async () => {
          throw new Error("unexpected owner startup");
        },
        { modelRoutes: false, scriptedBreaker: true },
      ),
    ).rejects.toThrow("scriptedBreaker requires modelRoutes to be enabled");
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
        // Same bounded fixture regression tripwires as the existing native measurement journey.
        const envelopes = Object.fromEntries(
          NATIVE_SOAK_MEASURES.map((name: string) => [
            name,
            name.endsWith("Growth")
              ? { minimum: -1_000_000, maximum: 100_000_000 }
              : { minimum: 0, maximum: 100_000 },
          ]),
        );
        envelopes.population = { minimum: 0, maximum: 4 }; // Fixture reproduction maxPopulation.
        envelopes.unmetNeeds = envelopes.shelterUse = { minimum: 0, maximum: 10000 };
        await owner.request("/owner-metrics", { scope: owner.scope });
        await owner.stop();
        await owner.withSqlClient(async (client) => {
          // Heap/TOAST maintenance is independent of MVCC: both cuts require idle physical writers.
          const relations = await client.query(`SELECT
          format('ALTER TABLE %I.%I SET (autovacuum_enabled=false%s)', n.nspname, c.relname,
            CASE WHEN c.reltoastrelid=0 THEN '' ELSE ', toast.autovacuum_enabled=false' END) AS configure,
          format('VACUUM %I.%I', n.nspname, c.relname) AS vacuum
          FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='clockgrove' AND c.relkind='r' ORDER BY c.oid`);
          for (const command of relations.rows as { configure: string; vacuum: string }[]) {
            await client.query(command.configure);
            await client.query(command.vacuum);
          }
        });
        const initialEvents = Number(await owner.sql("SELECT count(*) FROM clockgrove.events"));
        const collector = await startNativeSoak({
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
          route: "scripted",
          horizonDays: 1,
          envelopes,
          dedicatedDatabase: true,
        });
        await owner.start();
        const { configuration, post, wake } = await configurePolicyWake(
          owner,
          "fixture:breaker healthy",
          ACTOR,
        );
        const probe = async (root: string, input: string) => {
          await post("configure", {
            configuration: { ...configuration, compiledRoutine: "escalate", input },
            policy: { allowModel: true, modelBudget: 20 },
          });
          await wake(root);
        };
        const start = owner.world.birth.state.simulationTime;
        const midpoint = start + 43_200_000n; // One-day composition; full-year continuity is separate.
        const metrics: RuntimeMetricPoint[] = [];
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
        };
        await probe("soak-healthy", "fixture:breaker healthy");
        await advance("soak-before-outage", midpoint);
        await probe("soak-outage-before", "fixture:breaker overload");
        await advance("soak-during-outage", start + 86_400_000n);
        await probe("soak-outage-after", "fixture:breaker overload");
        await probe("soak-recovered", "fixture:breaker recover");
        metrics.push(
          ...((await owner.request("/owner-metrics", { scope: owner.scope }))
            .body as RuntimeMetricPoint[]),
        );
        await owner.stop();
        const attempts = await owner.withSqlClient((client) =>
          client.query(`SELECT
        a.causal_root AS root, a.status AS activation, s.status, s.outcome_code AS outcome,
        s.output_artifact_id IS NOT NULL AS output
        FROM clockgrove.actor_activations a
        JOIN clockgrove.agent_runs r ON r.tenant_id=a.tenant_id
          AND r.input_message_id='activation:' || a.activation_id
        JOIN clockgrove.run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.run_id
        WHERE s.kind='model_attempt' ORDER BY CASE a.causal_root
          WHEN 'soak-healthy' THEN 1 WHEN 'soak-outage-before' THEN 2
          WHEN 'soak-outage-after' THEN 3 WHEN 'soak-recovered' THEN 4 END`),
        );
        expect(attempts.rows).toEqual([
          {
            root: "soak-healthy",
            activation: "completed",
            status: "succeeded",
            outcome: null,
            output: true,
          },
          {
            root: "soak-outage-before",
            activation: "completed",
            status: "failed",
            outcome: "model_unavailable",
            output: false,
          },
          {
            root: "soak-outage-after",
            activation: "completed",
            status: "failed",
            outcome: "model_unavailable",
            output: false,
          },
          {
            root: "soak-recovered",
            activation: "completed",
            status: "succeeded",
            outcome: null,
            output: true,
          },
        ]);
        const routines = await owner.withSqlClient((client) =>
          client.query(
            `SELECT
        payload->'kernelEvent' AS event, simulation_time::text AS time FROM clockgrove.events
        WHERE command_id='soak-during-outage' AND event_type='routine.selected'
          AND simulation_time>$1 ORDER BY partition_sequence`,
            [midpoint.toString()],
          ),
        );
        expect(
          (routines.rows as { event: unknown; time: string }[])
            .map((row) => ({
              actor: (decodeCanonicalNode(row.event) as { payload: { objectId: string } }).payload
                .objectId,
              time: row.time,
            }))
            .sort((a, b) => a.actor.localeCompare(b.actor)),
        ).toEqual([
          { actor: "fixture.dependent", time: (start + 86_400_000n).toString() },
          { actor: "fixture.keeper", time: (start + 86_400_000n).toString() },
        ]);
        await collector.observeDay({ day: 1, metrics });
        const report = validateSoakReport(JSON.parse(JSON.stringify(collector.report())));
        expect(report.status).toBe("passed");
        expect(report.breaches).toEqual([]);
        const daily = report.samples.filter(
          (row: { period: { kind: string } }) => row.period.kind === "day",
        );
        const day = Object.fromEntries(
          daily.map((row: { measure: string; value: number }) => [row.measure, row.value]),
        );
        expect([day.commands, day.actorActivations, day.noOpHeartbeats, day.toolCalls]).toEqual([
          2, 4, 0, 0,
        ]);
        expect(day.modelCalls).toBe(
          Number(
            await owner.sql(
              "SELECT sum(model_calls) FROM clockgrove.run_steps WHERE kind='model_attempt'",
            ),
          ),
        );
        expect(day.modelCalls).toBe(4);
        expect([day.population, day.foodAvailability, day.unmetNeeds, day.shelterUse]).toEqual([
          3, 4095, 1211, 3333,
        ]);
        expect(day.events).toBe(
          Number(await owner.sql("SELECT count(*) FROM clockgrove.events")) - initialEvents,
        );
        for (const kind of ["month", "year"])
          expect(
            report.samples
              .filter((row: { period: { kind: string } }) => row.period.kind === kind)
              .map((row: { measure: string; value: number }) => [row.measure, row.value]),
          ).toEqual(
            daily.map((row: { measure: string; value: number }) => [row.measure, row.value]),
          );
      },
      { scriptedBreaker: true },
    );
  },
);
