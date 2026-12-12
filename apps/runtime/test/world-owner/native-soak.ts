import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeCanonicalNode, type RuntimeMetricPoint } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local qualification helper has no declarations.
import { NATIVE_SOAK_MEASURES, startNativeSoak } from "../../../../packages/testkit/src/soak/native.mjs";
// @ts-expect-error -- repository-local qualification helper has no declarations.
import { validateSoakReport } from "../../../../packages/testkit/src/soak/report.mjs";
import { applyBranchChangeset } from "../../src/branch-changesets.js";
import { readEcologyMeasurements } from "../../src/ecology-measurements.js";
import { configurePolicyWake, grantPolicyAccess } from "../policy-wake-fixture.js";
import { advanceCommand, stateHash } from "../world-fixture.js";
import { authoringBranches, authoringFixture } from "./authoring.js";
import {
  inspectNativeWorldOwner,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./native-harness.js";

const DAY = 86_400_000n;
const FILE = "packages/testkit/src/soak/native-year.mjs";
// Same overlapping resident workload as the scenario year qualification.
const ARRIVALS = [100, 200, 300];
// Existing native reference qualification uses a25-minute subprocess deadline.
const ROUTE_TIMEOUT_MS = 25 * 60_000;

export async function runNativeSoak(directory: string, horizonDays: number) {
  const manifest = {
    kind: "clockgrove.native-year-qualification",
    horizonDays,
    status: "running",
    routes: [] as unknown[],
  };
  try {
    for (const route of ["off", "scripted"] as const) {
      await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
        timeoutMs: ROUTE_TIMEOUT_MS,
        prepare: grantPolicyAccess,
        qualification: () =>
          withNativeWorldOwner(
            async (owner) => {
              const deadline = performance.now() + ROUTE_TIMEOUT_MS;
              const ctx = await authoringFixture(owner, `soak-${route}`);
              const scope = { ...ctx.scope, partitionId: ctx.head.partitionId };
              const materialized = await owner.withSqlClient((client) =>
                authoringBranches(client).materialize(
                  constructTrustedExecutionContext({
                    ...ctx.author,
                    ...ctx.scope,
                    grants: ["runtime:world-author", "runtime:world-command"],
                  }),
                  scope,
                ),
              );
              assert.equal(materialized.partitionId, scope.partitionId);
              assert.equal(materialized.spaceId, scope.spaceId);
              const branch: NativeWorldOwner = { ...owner, scope: ctx.scope };
              const query = (sql: string, values: readonly unknown[] = []) =>
                owner.withSqlClient((client) => client.query(sql, values));
              const scalar = async (sql: string, values: readonly unknown[] = []) =>
                (await query(sql, values)).rows[0] as Record<string, unknown>;
              const cut = async () => {
                const row = await scalar(
                  "SELECT state_hash, document FROM clockgrove.partition_states WHERE timeline_id=$1 AND partition_id=$2",
                  [scope.timelineId, scope.partitionId],
                );
                const state = (
                  decodeCanonicalNode(row.document) as { state: Parameters<typeof stateHash>[0] }
                ).state;
                assert.equal(await stateHash(state), row.state_hash);
                return row.state_hash;
              };
              await owner.request("/owner-metrics", { scope: owner.scope });
              await owner.stop();
              // Physical relation sizes require quiescent writers and heap/TOAST maintenance.
              const tables =
                await query(`SELECT format('ALTER TABLE %I.%I SET (autovacuum_enabled=false%s)', n.nspname,c.relname,
            CASE WHEN c.reltoastrelid=0 THEN '' ELSE ', toast.autovacuum_enabled=false' END) AS configure,
            format('VACUUM %I.%I', n.nspname,c.relname) AS vacuum FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='clockgrove' AND c.relkind='r' ORDER BY c.oid`);
              for (const row of tables.rows as { configure: string; vacuum: string }[]) {
                await query(row.configure);
                await query(row.vacuum);
              }
              const envelopes = Object.fromEntries(
                NATIVE_SOAK_MEASURES.map((name: string) => [
                  name,
                  name.endsWith("Growth")
                    ? { minimum: -1_000_000, maximum: 100_000_000 }
                    : { minimum: 0, maximum: 100_000 },
                ]),
              );
              envelopes.population = { minimum: 0, maximum: 4 }; // Installed reference population cap.
              envelopes.unmetNeeds = envelopes.shelterUse = { minimum: 0, maximum: 10000 };
              envelopes.toolCalls = { minimum: 0, maximum: 0 };
              if (route === "off") envelopes.modelCalls = { minimum: 0, maximum: 0 };
              const replayScope = {
                tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
                worldId: decodeOpaqueId(scope.worldId, "WorldId"),
                timelineId: decodeOpaqueId(scope.timelineId, "TimelineId"),
                partitionId: decodeOpaqueId(scope.partitionId, "PartitionId"),
              };
              const collector = await startNativeSoak({
                query,
                readEcology: (window: { fromSimulationTime: bigint; throughSequence: bigint }) =>
                  owner.withSqlClient((client) =>
                    readEcologyMeasurements(
                      client,
                      {
                        tenantId: replayScope.tenantId,
                        principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
                        privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
                      },
                      replayScope,
                      { ...window, packHash: owner.world.artifact.contentHash },
                    ),
                  ),
                scope,
                seed: owner.world.artifact.contentHash,
                route,
                horizonDays,
                envelopes,
                dedicatedDatabase: true,
              });
              const start = owner.world.birth.state.simulationTime;
              const midpoint = Math.max(1, Math.floor(horizonDays / 2));
              const routines: number[] = [],
                arrivals: string[] = [],
                restart: unknown[] = [];
              let metrics: RuntimeMetricPoint[] = [];
              await owner.start();
              const drain = async () =>
                metrics.push(
                  ...((await owner.request("/owner-metrics", { scope: owner.scope }))
                    .body as RuntimeMetricPoint[]),
                );
              const probe = async (input: string, root: string) => {
                const actor = horizonDays >= 200 ? "soak.resident-100" : "fixture.keeper";
                const { configuration, post, wake } = await configurePolicyWake(
                  branch,
                  input,
                  actor,
                );
                await post("configure", {
                  configuration: { ...configuration, compiledRoutine: "escalate", input },
                  policy: { allowModel: true, modelBudget: 20 },
                });
                await wake(root);
              };
              for (let day = 1; day <= horizonDays; day++) {
                assert.ok(performance.now() < deadline, "Native route deadline exceeded");
                if (day === midpoint && route === "scripted") {
                  await probe("fixture:breaker healthy", "soak-healthy");
                  await probe("fixture:breaker overload", "soak-outage-before");
                }
                const before = Number(
                  (
                    await scalar(
                      "SELECT covered_head_sequence AS n FROM clockgrove.partition_states WHERE timeline_id=$1 AND partition_id=$2",
                      [scope.timelineId, scope.partitionId],
                    )
                  ).n,
                );
                const command = advanceCommand(
                  owner.world,
                  `soak-${route}-${day}`,
                  start + BigInt(day) * DAY,
                  null,
                  { maxInputs: 1024, maxEvents: 4096 },
                );
                const response = await owner.submit(
                  { ...command, target: { ...command.target, timelineId: replayScope.timelineId } },
                  { timelineId: scope.timelineId },
                );
                assert.equal(response.status, 200, JSON.stringify(response.body));
                for (let chunk = 0; ; chunk++) {
                  const row = await scalar(
                    "SELECT continuation IS NOT NULL AS unfinished FROM clockgrove.partition_states WHERE timeline_id=$1 AND partition_id=$2",
                    [scope.timelineId, scope.partitionId],
                  );
                  if (row.unfinished === false) break;
                  assert.ok(chunk < 4096, "Native daily continuation limit exceeded");
                  await drain();
                  const resumed = await owner.request("/resume", {
                    ...ctx.scope,
                    commandId: `soak-resume-${day}-${chunk}`,
                  });
                  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
                  assert.notEqual(resumed.body, null);
                  assert.ok(performance.now() < deadline, "Native route deadline exceeded");
                }
                const count = Number(
                  (
                    await scalar(
                      "SELECT count(*) AS n FROM clockgrove.events WHERE timeline_id=$1 AND partition_id=$2 AND partition_sequence>$3 AND event_type='routine.selected' AND simulation_time>$4 AND simulation_time<=$5",
                      [
                        scope.timelineId,
                        scope.partitionId,
                        before,
                        (start + BigInt(day - 1) * DAY).toString(),
                        (start + BigInt(day) * DAY).toString(),
                      ],
                    )
                  ).n,
                );
                assert.ok(count > 0, `${route}: routines stopped on day${day}`);
                routines.push(count);
                if (day === midpoint) {
                  await drain();
                  await owner.hibernateSpace(ctx.scope);
                  const beforeRestart = await cut();
                  await owner.replace(false);
                  assert.equal(await cut(), beforeRestart);
                  const hydrated = await inspectNativeWorldOwner(branch);
                  assert.equal(await stateHash(hydrated.partition.document.state), beforeRestart);
                  restart.push({ day, hash: beforeRestart });
                  if (route === "scripted") {
                    await probe("fixture:breaker overload", "soak-outage-after");
                    await probe("fixture:breaker recover", "soak-recovered");
                  }
                }
                await drain();
                await owner.stop();
                await collector.observeDay({ day, metrics });
                metrics = [];
                if (day < horizonDays) {
                  await owner.start();
                  if (ARRIVALS.includes(day)) {
                    const id = `soak.resident-${day}`;
                    const result = await owner.withSqlClient((client) =>
                      applyBranchChangeset(
                        client,
                        authoringBranches(client),
                        ctx.author,
                        ctx.scope,
                        {
                          ...ctx.common,
                          changesetId: `arrival-${day}`,
                          intentSummary: `Resident arrival on day${day}`,
                          requiredGrants: [{ grant: "world.author.entities" }],
                          operations: [
                            {
                              opId: `arrival-${day}`,
                              action: "create",
                              target: "entity",
                              id,
                              symbol: null,
                              archetypeId: "fixture.resident-kind@1",
                              spaceId: { id: "fixture.neighborhood" },
                              locationId: { id: "fixture.den" },
                            },
                          ],
                        },
                        ctx.catalog,
                        undefined,
                        { record: (point) => metrics.push(point) },
                      ),
                    );
                    assert.equal(result.status, "ready", JSON.stringify(result));
                    arrivals.push(id);
                  }
                }
                process.stdout.write(`${route} day${day}/${horizonDays} routines=${count}\n`);
              }
              const report = validateSoakReport(collector.report());
              assert.equal(report.status, "passed", JSON.stringify(report.breaches));
              const attempts = await query(
                `SELECT a.causal_root AS root,s.status,s.outcome_code AS outcome,s.output_artifact_id IS NOT NULL AS output
            FROM clockgrove.actor_activations a JOIN clockgrove.agent_runs r ON r.tenant_id=a.tenant_id AND r.input_message_id='activation:'||a.activation_id
            JOIN clockgrove.run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.run_id WHERE a.timeline_id=$1 AND s.kind='model_attempt' ORDER BY a.causal_root`,
                [scope.timelineId],
              );
              assert.deepEqual(
                attempts.rows,
                route === "off"
                  ? []
                  : [
                      { root: "soak-healthy", status: "succeeded", outcome: null, output: true },
                      {
                        root: "soak-outage-after",
                        status: "failed",
                        outcome: "model_unavailable",
                        output: false,
                      },
                      {
                        root: "soak-outage-before",
                        status: "failed",
                        outcome: "model_unavailable",
                        output: false,
                      },
                      { root: "soak-recovered", status: "succeeded", outcome: null, output: true },
                    ],
              );
              for (const measure of NATIVE_SOAK_MEASURES)
                for (const [kind, count] of [
                  ["day", horizonDays],
                  ["month", Math.ceil(horizonDays / 30)],
                  ["year", 1],
                ] as const)
                  assert.equal(
                    report.samples.filter(
                      (sample: { measure: string; period: { kind: string } }) =>
                        sample.measure === measure && sample.period.kind === kind,
                    ).length,
                    count,
                  );
              await writeFile(
                join(directory, `${route}.json`),
                `${JSON.stringify({ report, routines, arrivals, restart, attempts: attempts.rows }, null, 2)}\n`,
              );
              manifest.routes.push({ route, report: `${route}.json`, finalHash: await cut() });
            },
            { modelRoutes: route === "scripted", scriptedBreaker: route === "scripted" },
          ),
      });
    }
    manifest.status = "passed";
  } finally {
    if (manifest.status !== "passed") manifest.status = "failed";
    await writeFile(join(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return manifest;
}
