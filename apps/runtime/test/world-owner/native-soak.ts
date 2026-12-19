import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeCanonicalNode,
  encodeCanonicalNode,
  type RuntimeMetricPoint,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
// @ts-expect-error -- repository-local qualification helper has no declarations.
import { calibrate, hostBound } from "../../../../packages/testkit/src/host-calibration.mjs";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local qualification helper has no declarations.
import { NATIVE_SOAK_MEASURES, startNativeSoak } from "../../../../packages/testkit/src/soak/native.mjs";
// @ts-expect-error -- repository-local qualification helper has no declarations.
import { validateSoakReport } from "../../../../packages/testkit/src/soak/report.mjs";
import { applyBranchChangeset } from "../../src/branch-changesets.js";
import { readEcologyCut, type VerifiedEcologyCut } from "../../src/ecology-measurements.js";
import { commitPhysicalPromotion, reviewPhysicalPromotion } from "../../src/transfer-promotion.js";
import { configurePolicyWake, grantPolicyAccess } from "../policy-wake-fixture.js";
import {
  advanceCommand,
  publicState,
  SOAK_ARRIVAL_DAYS,
  soakArrivalNook,
  stateHash,
} from "../world-fixture.js";
import { authoringBranches, authoringFixture } from "./authoring.js";
import {
  inspectNativeWorldOwner,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./native-harness.js";
import {
  nativeReferenceInvariant,
  nativeResourceChanges,
  nativeSoakSemanticHash,
  promotionDecisions,
  runNativeSoakModes,
  settleNativeSoak,
} from "./native-soak-modes.js";
import { promotionCreator } from "./promotion-case.js";

const DAY = 86_400_000n;
const FILE = "packages/testkit/src/soak/native-year.mjs";
// Same overlapping resident workload as the scenario year qualification.
const ARRIVALS = SOAK_ARRIVAL_DAYS;
// Decision: each route gets the native reference qualification's 25-minute subprocess deadline on
// the reference host, stretched on a slower host by its calibration: GitHub's runners take from
// about 1,000 s to over 1,500 s for the same route (#1637).
const BASE_ROUTE_TIMEOUT_MS = 25 * 60_000;

export async function runNativeSoak(directory: string, horizonDays: number) {
  const calibrationMs = calibrate();
  const routeTimeoutMs = hostBound(BASE_ROUTE_TIMEOUT_MS, calibrationMs);
  const manifest = {
    kind: "clockgrove.native-year-qualification",
    horizonDays,
    status: "running",
    routes: [] as unknown[],
  };
  try {
    for (const route of ["off", "scripted"] as const) {
      const routeStarted = performance.now();
      const deadline = routeStarted + routeTimeoutMs;
      let controls: Awaited<ReturnType<typeof runNativeSoakModes>> | undefined;
      await runNativeWorldOwnerProcess(FILE, "fixture/reference+soak-learning-off", {
        timeoutMs: routeTimeoutMs,
        prepare: grantPolicyAccess,
        qualification: () =>
          withNativeWorldOwner(
            async (owner) => {
              controls = await runNativeSoakModes(owner, horizonDays, arrive, deadline, true);
            },
            {
              ruleExecution: "off",
              consolidation: true,
              modelRoutes: route === "scripted",
              scriptedBreaker: route === "scripted",
            },
          ),
      });
      assert.ok(controls);
      const controlsEnded = performance.now();
      const modes = controls;
      await writeFile(
        join(directory, `${route}-equivalence.json`),
        `${JSON.stringify(modes, null, 2)}\n`,
      );
      assert.ok(
        modes.runs.every((run) => run.hash === modes.runs[0]?.hash),
        "Native continuous/catch-up/fast-forward control hashes differ",
      );
      const referenceTimeoutMs = Math.floor(deadline - performance.now());
      assert.ok(referenceTimeoutMs > 0, "Native route deadline exceeded");
      let referenceModes: Awaited<ReturnType<typeof runNativeSoakModes>> | undefined;
      await runNativeWorldOwnerProcess(FILE, "fixture/reference+soak", {
        timeoutMs: referenceTimeoutMs,
        prepare: grantPolicyAccess,
        qualification: () =>
          withNativeWorldOwner(
            async (owner) => {
              referenceModes = await runNativeSoakModes(owner, horizonDays, arrive, deadline);
            },
            {
              ruleExecution: "off",
              consolidation: true,
              modelRoutes: route === "scripted",
              scriptedBreaker: route === "scripted",
            },
          ),
      });
      assert.ok(referenceModes);
      const referenceEnded = performance.now();
      const reference = referenceModes;
      await writeFile(
        join(directory, `${route}-reference-equivalence.json`),
        `${JSON.stringify(reference, null, 2)}\n`,
      );
      for (const run of reference.runs)
        assert.deepEqual(
          run.invariant,
          reference.runs[0]!.invariant,
          `Reference ${run.name} ecological invariants differ from continuous`,
        );
      const remainingMs = Math.floor(deadline - performance.now());
      assert.ok(remainingMs > 0, "Native route deadline exceeded");
      await runNativeWorldOwnerProcess(FILE, "fixture/reference+soak", {
        timeoutMs: remainingMs,
        prepare: grantPolicyAccess,
        qualification: async () => {
          await withNativeWorldOwner(
            async (owner) => {
              const scope = {
                ...owner.scope,
                partitionId: `${owner.world.birth.world.partitionId}:${owner.scope.spaceId}`,
              };
              const query = (sql: string, values: readonly unknown[] = []) =>
                owner.withSqlClient((client) => client.query(sql, values));
              const scalar = async (sql: string, values: readonly unknown[] = []) =>
                (await query(sql, values)).rows[0] as Record<string, unknown>;
              const number = async (sql: string, values: readonly unknown[] = []) =>
                Number((await scalar(sql, values)).n);
              const committed = async () => {
                const row = await scalar(
                  "SELECT state_hash, document FROM clockgrove.partition_states WHERE timeline_id=$1 AND partition_id=$2",
                  [scope.timelineId, scope.partitionId],
                );
                const state = (
                  decodeCanonicalNode(row.document) as { state: Parameters<typeof stateHash>[0] }
                ).state;
                assert.equal(await stateHash(state), row.state_hash);
                return { state, hash: row.state_hash };
              };
              const cut = async () => (await committed()).hash;
              await owner.request("/owner-metrics", { scope: owner.scope });
              await owner.stop();
              // Physical relation sizes require quiescent writers and heap/TOAST maintenance.
              const tables = await query(`SELECT format('%I.%I', n.nspname,c.relname) AS name,
            format('ALTER TABLE %I.%I SET (autovacuum_enabled=false%s)', n.nspname,c.relname,
            CASE WHEN c.reltoastrelid=0 THEN '' ELSE ', toast.autovacuum_enabled=false' END) AS configure,
            format('VACUUM %I.%I', n.nspname,c.relname) AS vacuum FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='clockgrove' AND c.relkind='r' ORDER BY c.oid`);
              const rows = tables.rows as { name: string; configure: string; vacuum: string }[];
              for (const row of rows) {
                await query(row.configure);
                await query(row.vacuum);
              }
              // Disabling autovacuum also disables autoanalyze. Without it the planner keeps the
              // first day's statistics while the tables grow, and plans consolidation reads as if
              // they were empty: their cost then grows with history. A deployment analyzes as its
              // tables grow, so the soak does too, at each quiescent day boundary, after the day's
              // sizes are measured. ANALYZE writes statistics to the catalog, not to these tables.
              const analyze = `ANALYZE ${rows.map((row) => row.name).join(", ")}`;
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
              envelopes.catchUpDuration = envelopes.fastForwardDuration = {
                minimum: 0,
                maximum: 600_000,
              };
              envelopes.consolidationCalls = { minimum: 0, maximum: 100_000 };
              envelopes.toolCalls = { minimum: 0, maximum: 0 };
              if (route === "off") envelopes.modelCalls = { minimum: 0, maximum: 0 };
              const replayScope = {
                tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
                worldId: decodeOpaqueId(scope.worldId, "WorldId"),
                timelineId: decodeOpaqueId(scope.timelineId, "TimelineId"),
                partitionId: decodeOpaqueId(scope.partitionId, "PartitionId"),
                spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
              };
              // Each day's read validates and replays only past the cut the previous day verified.
              let verifiedCut: VerifiedEcologyCut | undefined;
              const collector = await startNativeSoak({
                query,
                readEcology: (window: { fromSimulationTime: bigint; throughSequence: bigint }) =>
                  owner.withSqlClient(async (client) => {
                    const read = await readEcologyCut(
                      client,
                      {
                        tenantId: replayScope.tenantId,
                        principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
                        privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
                      },
                      replayScope,
                      { ...window, packHash: owner.world.artifact.contentHash },
                      verifiedCut,
                    );
                    verifiedCut = read.cut;
                    return read.measurements;
                  }),
                scope,
                seed: owner.world.artifact.contentHash,
                route,
                horizonDays,
                envelopes,
                dedicatedDatabase: true,
                additionalMeasures: [
                  "consolidationCalls",
                  "catchUpDuration",
                  "fastForwardDuration",
                ],
              });
              const start = owner.world.birth.state.simulationTime;
              const midpoint = Math.max(1, Math.floor(horizonDays / 2));
              const routines: number[] = [],
                arrivals: string[] = [],
                restart: unknown[] = [];
              let metrics: RuntimeMetricPoint[] = [];
              let priorConsolidations = await number(
                "SELECT count(*) AS n FROM clockgrove.consolidation_jobs WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4 AND state='committed'",
                [
                  owner.scope.tenantId,
                  owner.scope.worldId,
                  owner.scope.timelineId,
                  owner.scope.spaceId,
                ],
              );
              await owner.start();
              const drain = async () =>
                metrics.push(
                  ...((await owner.request("/owner-metrics", { scope: owner.scope }))
                    .body as RuntimeMetricPoint[]),
                );
              // The production snapshot cron's sweep, with its own interval and limits: a deployment
              // snapshots a partition every 2,000 events, so replay after a restart starts near the
              // head. Every snapshot it writes is verified by exact replay first.
              const snapshots = { written: 0 };
              const sweepSnapshots = async (day: number) => {
                const started = performance.now();
                const swept = await owner.request("/snapshots/sweep", {});
                assert.equal(swept.status, 200, "Snapshot sweep failed");
                const counts = swept.body as {
                  readonly written: number;
                  readonly notQuiescent: number;
                  readonly legacyHeads: number;
                  readonly verificationFailures: number;
                  readonly partitionFailures: number;
                };
                // Deferral depends on load; anything else that skips a due partition is a failure.
                assert.equal(
                  counts.notQuiescent,
                  0,
                  "Snapshot sweep found a partition mid-command",
                );
                assert.equal(counts.legacyHeads, 0, "Snapshot sweep found a legacy head");
                assert.equal(counts.verificationFailures, 0, "Snapshot sweep verification failed");
                assert.equal(counts.partitionFailures, 0, "Snapshot sweep partition failed");
                snapshots.written += counts.written;
                if (counts.written > 0)
                  process.stdout.write(
                    `${route} day${day} snapshot sweep wrote ${counts.written} in ${Math.round(performance.now() - started)} ms\n`,
                  );
              };
              const probe = async (input: string, root: string) => {
                const { state } = await committed();
                const alive = (id: string) =>
                  !state.lifecycle?.entries.some(
                    (entry) => entry.objectId === id && entry.death !== null,
                  );
                const actor = state.entities.find(
                  (entity) => entity.conversationMode === "cognitive" && alive(entity.objectId),
                )?.objectId;
                assert.ok(actor, `No living conversational actor for ${root}`);
                const wake = await configurePolicyWake(owner, input, actor);
                await wake.post("configure", {
                  configuration: { ...wake.configuration, compiledRoutine: "escalate", input },
                  policy: { allowModel: true, modelBudget: 20 },
                });
                await wake.postHeartbeat(root);
                // Match the runtime configuration's 30-second completion polling budget.
                await waitForOwnerSql(
                  async (sql) => String((await scalar(sql, [root])).n),
                  "SELECT count(*) AS n FROM clockgrove.actor_activations WHERE causal_root=$1 AND status='completed'",
                  "1",
                  600_000,
                );
              };
              for (let day = 1; day <= horizonDays; day++) {
                assert.ok(performance.now() < deadline, "Native route deadline exceeded");
                if (day === midpoint && route === "scripted") {
                  await probe("fixture:breaker healthy", "soak-healthy");
                  await probe("fixture:breaker overload", "soak-outage-before");
                }
                const dayStart = start + BigInt(day - 1) * DAY;
                const dayEnd = dayStart + DAY;
                const before = await number(
                  "SELECT covered_head_sequence AS n FROM clockgrove.partition_states WHERE timeline_id=$1 AND partition_id=$2",
                  [scope.timelineId, scope.partitionId],
                );
                const command = advanceCommand(owner.world, `soak-${route}-${day}`, dayEnd, null, {
                  maxInputs: 1024,
                  maxEvents: 4096,
                });
                const response = await owner.submit(command);
                assert.equal(response.status, 200, JSON.stringify(response.body));
                for (let chunk = 0; ; chunk++) {
                  const row = await scalar(
                    "SELECT continuation IS NOT NULL AS unfinished FROM clockgrove.partition_states WHERE timeline_id=$1 AND partition_id=$2",
                    [scope.timelineId, scope.partitionId],
                  );
                  if (row.unfinished === false) break;
                  // Decision: 4096 resumptions admit up to 4096*1024 inputs and 4096*4096 events,
                  // well above the 100000/day operation envelopes, leaving headroom for ordinary
                  // bounded work while failing runaway resumptions instead of truncating a day.
                  // This qualification fuse is separate from the route's wall-time deadline.
                  assert.ok(chunk < 4096, "Native daily continuation limit exceeded");
                  await drain();
                  const resumed = await owner.request("/resume", {
                    ...owner.scope,
                    commandId: `soak-resume-${day}-${chunk}`,
                  });
                  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
                  assert.notEqual(resumed.body, null);
                  assert.ok(performance.now() < deadline, "Native route deadline exceeded");
                }
                const settled = await owner.request(
                  `/scene/rule-passes?${new URLSearchParams(owner.scope)}`,
                  null,
                );
                assert.deepEqual(settled.body, { settled: true });
                const routineWindow = [before, dayStart.toString(), dayEnd.toString()];
                const count = await number(
                  "SELECT count(*) AS n FROM clockgrove.events WHERE timeline_id=$1 AND partition_id=$2 AND partition_sequence>$3 AND event_type='routine.selected' AND simulation_time>$4 AND simulation_time<=$5",
                  [scope.timelineId, scope.partitionId, ...routineWindow],
                );
                assert.ok(count > 0, `${route}: routines stopped on day${day}`);
                routines.push(count);
                if (day === midpoint) {
                  await settleNativeSoak(owner);
                  await drain();
                  const beforeRestart = await cut();
                  await owner.hibernateSpace();
                  await owner.replace(false);
                  assert.equal(await cut(), beforeRestart);
                  const hydrated = await inspectNativeWorldOwner(owner);
                  assert.equal(await stateHash(hydrated.partition.document.state), beforeRestart);
                  restart.push({ day, hash: beforeRestart });
                  if (route === "scripted") {
                    await probe("fixture:breaker overload", "soak-outage-after");
                    await probe("fixture:breaker recover", "soak-recovered");
                  }
                }
                await settleNativeSoak(owner);
                await sweepSnapshots(day);
                const totalConsolidations = await number(
                  "SELECT count(*) AS n FROM clockgrove.consolidation_jobs WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4 AND state='committed'",
                  [
                    owner.scope.tenantId,
                    owner.scope.worldId,
                    owner.scope.timelineId,
                    owner.scope.spaceId,
                  ],
                );
                await drain();
                await owner.stop();
                await collector.observeDay({
                  day,
                  metrics,
                  additional: {
                    consolidationCalls: totalConsolidations - priorConsolidations,
                    catchUpDuration: reference.durations["catch-up"]![day - 1],
                    fastForwardDuration: reference.durations["fast-forward"]![day - 1],
                  },
                });
                priorConsolidations = totalConsolidations;
                metrics = [];
                if (day < horizonDays) {
                  await query(analyze);
                  await owner.start();
                  if (ARRIVALS.includes(day)) {
                    await arrive(owner, day, metrics);
                    const id = `soak.resident-${day}`;
                    arrivals.push(id);
                  }
                }
                process.stdout.write(`${route} day${day}/${horizonDays} routines=${count}\n`);
              }
              const report = validateSoakReport(collector.report());
              const attempts = await query(
                `SELECT a.causal_root AS root,s.status,s.outcome_code AS outcome,s.output_artifact_id IS NOT NULL AS output
            FROM clockgrove.actor_activations a JOIN clockgrove.agent_runs r ON r.tenant_id=a.tenant_id AND r.input_message_id='activation:'||a.activation_id
            JOIN clockgrove.run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.run_id WHERE a.timeline_id=$1 AND s.kind='model_attempt' ORDER BY a.causal_root`,
                [scope.timelineId],
              );
              await writeFile(
                join(directory, `${route}.json`),
                `${JSON.stringify({ report, routines, arrivals, restart, snapshotsWritten: snapshots.written, attempts: attempts.rows, equivalenceBasis: reference.basis, equivalenceInvariant: reference.invariant, equivalenceProvenance: reference.provenance, equivalenceDifferences: reference.differences, equivalence: reference.runs, controlledEquivalence: modes, continuousState: encodeCanonicalNode(publicState((await committed()).state)) }, null, 2)}\n`,
              );
              const finalHash = await cut();
              const semanticHash = await nativeSoakSemanticHash(
                (await committed()).state,
                await promotionDecisions(owner),
              );
              assert.equal(reference.provenance.artifactHash, owner.world.artifact.contentHash);
              const measuredState = (await committed()).state;
              const measuredChanges = await nativeResourceChanges(owner, measuredState, deadline);
              const measuredInvariant = encodeCanonicalNode(
                nativeReferenceInvariant(measuredState, measuredChanges.totals),
              );
              await writeFile(
                join(directory, `${route}-reference-invariant.json`),
                `${JSON.stringify({ measuredInvariant, referenceInvariant: reference.runs[0]!.invariant, resourceChanges: encodeCanonicalNode(measuredChanges.totals), provenance: reference.provenance }, null, 2)}\n`,
              );
              assert.deepEqual(
                measuredInvariant,
                reference.runs[0]!.invariant,
                "Measured reference world differs from continuous reference invariants",
              );
              // Wall time against the route's deadline: the two mode runs, then the measured year.
              const now = performance.now();
              const timing = {
                budgetMs: routeTimeoutMs,
                calibrationMs,
                controlModesMs: Math.round(controlsEnded - routeStarted),
                referenceModesMs: Math.round(referenceEnded - controlsEnded),
                measuredMs: Math.round(now - referenceEnded),
                routeMs: Math.round(now - routeStarted),
              };
              process.stdout.write(`${route} timing ${JSON.stringify(timing)}\n`);
              manifest.routes.push({
                route,
                timing,
                report: `${route}.json`,
                finalHash,
                semanticHash,
                equivalenceBasis: reference.basis,
                equivalenceInvariant: reference.invariant,
                equivalenceProvenance: reference.provenance,
                equivalenceDifferences: reference.differences,
                measuredInvariant,
                equivalence: reference.runs,
                controlledEquivalence: modes.runs,
              });
              assert.ok(priorConsolidations > 0, "Native consolidation never executed");
              assert.ok(snapshots.written > 0, "Native snapshot sweep never wrote a snapshot");
              // The outer finally retains this reference even when a verdict assertion throws.
              assert.equal(report.status, "passed", JSON.stringify(report.breaches));
              assert.deepEqual(
                (attempts.rows as Record<string, unknown>[]).map(
                  ({ root, status, outcome, output }) => [root, status, outcome, output],
                ),
                route === "off"
                  ? []
                  : [
                      ["soak-healthy", "succeeded", null, true],
                      ["soak-outage-after", "failed", "model_unavailable", false],
                      ["soak-outage-before", "failed", "model_unavailable", false],
                      ["soak-recovered", "succeeded", null, true],
                    ],
              );
              const samples = report.samples as { measure: string; period: { kind: string } }[];
              for (const measure of [
                ...NATIVE_SOAK_MEASURES,
                "consolidationCalls",
                "catchUpDuration",
                "fastForwardDuration",
              ]) {
                const count = (kind: string) =>
                  samples.filter((s) => s.measure === measure && s.period.kind === kind).length;
                assert.deepEqual(
                  [count("day"), count("month"), count("year")],
                  [horizonDays, Math.ceil(horizonDays / 30), 1],
                );
              }
            },
            {
              ruleExecution: "off",
              consolidation: true,
              modelRoutes: route === "scripted",
              scriptedBreaker: route === "scripted",
            },
          );
        },
      });
    }
    manifest.status = "passed";
  } finally {
    if (manifest.status !== "passed") manifest.status = "failed";
    await writeFile(join(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return manifest;
}

/**
 * The host's post-commit rule pass runs after a command returns, and a branch forked while the
 * pass trails the partition head (or holds a pending firing or held group) is refused with
 * `branch_base_incomplete`. Wait for the pass to cover the head, about 30 seconds at most, as
 * `settleNativeSoak` waits for consolidation.
 */
async function settleRulePass(owner: Parameters<Parameters<typeof withNativeWorldOwner>[0]>[0]) {
  const { tenantId, worldId, timelineId, spaceId } = owner.scope;
  const scope = `tenant_id='${tenantId}' AND world_id='${worldId}' AND timeline_id='${timelineId}' AND partition_id='${owner.world.birth.world.partitionId}:${spaceId}'`;
  await waitForOwnerSql(
    owner.sql,
    `SELECT (coalesce((SELECT max(partition_sequence) FROM clockgrove.events WHERE ${scope}),0)
      <= coalesce((SELECT covered_sequence FROM clockgrove.rule_pass_cursors
        WHERE ${scope} AND NOT carry ? 'held'),-1)
      AND NOT EXISTS (SELECT 1 FROM clockgrove.rule_firings WHERE ${scope} AND disposition='pending'))::text`,
    "true",
    600_000,
  );
}

async function arrive(
  owner: Parameters<Parameters<typeof withNativeWorldOwner>[0]>[0],
  day: number,
  metrics: RuntimeMetricPoint[],
) {
  await settleRulePass(owner);
  const ctx = await authoringFixture(owner, `arrival-${day}`);
  const id = `soak.resident-${day}`;
  const intent = {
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
        locationId: { id: soakArrivalNook(day) },
      },
    ],
  };
  await owner.withSqlClient(async (client) => {
    const branches = authoringBranches(client);
    const applied = await applyBranchChangeset(
      client,
      branches,
      ctx.author,
      ctx.scope,
      intent,
      ctx.catalog,
    );
    assert.equal(applied.status, "ready", JSON.stringify(applied));
    assert.ok("commands" in applied);
    assert.deepEqual(
      applied.commands.map(({ receipt, type }) => [receipt?.status, type]),
      [["committed", "world.entity.create"]],
    );
    const args = [
      client,
      branches,
      promotionCreator(ctx.author),
      ctx.scope,
      intent,
      ctx.catalog,
      `arrival-${day}`,
      [],
    ] as const;
    const review = await reviewPhysicalPromotion(...args);
    assert.equal(
      review.status,
      "needs_confirmation",
      JSON.stringify(review, (_key, value: unknown) =>
        typeof value === "bigint" ? value.toString() : value,
      ),
    );
    assert.ok("operationsHash" in review);
    const committed = await commitPhysicalPromotion(
      ...args,
      { decision: "confirm", operationsHash: review.operationsHash },
      undefined,
      { record: (point) => metrics.push(point) },
    );
    assert.equal(committed.status, "committed", JSON.stringify(committed));
  });
}
