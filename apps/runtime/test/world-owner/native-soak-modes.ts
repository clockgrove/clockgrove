import assert from "node:assert/strict";
import {
  canonicalBytes,
  decodeCanonicalNode,
  encodeCanonicalNode,
  type RuntimeMetricPoint,
  TRUSTED_ID_PREFIX,
} from "@clockgrove/application";
import {
  addResourceQuantityChanges,
  checkResourceQuantityConservation,
  dispatchWorldDecision,
  emptyResourceQuantityChanges,
  movementIdFor,
  type ScheduledItem,
  sha256Hex,
  type WorldScheduledPayload,
  type WorldSemanticEvent,
  worldResourceTotals,
} from "@clockgrove/kernel";
import { decodeResource } from "@clockgrove/world-pack-sdk";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local qualification helpers have no declarations.
import { physicalDifferences, referenceStateInvariant } from "../../../../packages/testkit/src/soak/native.mjs";
import { advanceCommand, publicState, SOAK_ARRIVAL_DAYS, stateHash } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";

const DAY = 86_400_000n;

/** Native equivalents of the scenario collector's alternate command boundary plans. */
export async function runNativeSoakModes(
  owner: NativeWorldOwner,
  horizonDays: number,
  arrive: (owner: NativeWorldOwner, day: number, metrics: RuntimeMetricPoint[]) => Promise<void>,
  deadline: number,
  control = false,
) {
  const policy = (path: string) => {
    const bytes = owner.world.source.resources[path];
    assert.ok(bytes, `Missing control policy ${path}`);
    return decodeResource(bytes, path) as Record<string, unknown>;
  };
  const learning = policy("policies/belief.json").learning;
  const relationships = policy("policies/relationship.json").relationships;
  if (control) {
    assert.equal(learning, "off");
    assert.equal(relationships, "off");
  } else {
    assert.notEqual(learning, "off");
    assert.notEqual(relationships, "off");
  }
  const provenance = {
    pack: owner.packName,
    artifactHash: owner.world.artifact.contentHash,
    policies: { learning, relationships },
  };
  const durations: Record<string, number[]> = {};
  const runs: {
    name: string;
    hash: string;
    boundaries: number[];
    state: ReturnType<typeof encodeCanonicalNode>;
    invariant: ReturnType<typeof encodeCanonicalNode>;
    resourceChanges: ReturnType<typeof encodeCanonicalNode>;
  }[] = [];
  for (const name of ["continuous", "catch-up", "fast-forward"]) {
    await owner.reset();
    const arrivals = SOAK_ARRIVAL_DAYS.filter((day) => day < horizonDays);
    const boundaries = new Set([...arrivals, horizonDays]);
    if (name === "continuous") {
      for (let day = 1; day <= horizonDays; day++) boundaries.add(day);
    } else if (name === "catch-up") {
      if (horizonDays > 1 && horizonDays <= 30) boundaries.add(1);
      for (let day = 30; day < horizonDays; day += 30) boundaries.add(day);
    }
    durations[name] = Array.from({ length: horizonDays }, () => 0);
    const ordered = [...boundaries].sort((a, b) => a - b);
    for (const day of ordered) {
      assert.ok(performance.now() < deadline, "Native route deadline exceeded");
      const started = performance.now();
      const target = owner.world.birth.state.simulationTime + BigInt(day) * DAY;
      const command = advanceCommand(owner.world, `soak-mode-${name}-${day}`, target, null, {
        maxInputs: 1024,
        maxEvents: 4096,
      });
      const response = await owner.submit(command);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      for (let chunk = 0; ; chunk++) {
        assert.ok(performance.now() < deadline, "Native route deadline exceeded");
        const unfinished = await owner.withSqlClient(async (client) => {
          const result = await client.query(
            "SELECT continuation IS NOT NULL AS unfinished FROM clockgrove.partition_states WHERE timeline_id=$1 AND partition_id=$2",
            [
              owner.scope.timelineId,
              `${owner.world.birth.world.partitionId}:${owner.scope.spaceId}`,
            ],
          );
          assert.equal(result.rows.length, 1);
          return String((result.rows[0] as { unfinished: boolean }).unfinished);
        });
        if (unfinished === "false") break;
        // Same qualification fuse as the daily continuous run; never truncate an unfinished span.
        assert.ok(chunk < 4096, "Native mode continuation limit exceeded");
        const resumed = await owner.request("/resume", {
          ...owner.scope,
          commandId: `soak-mode-${name}-${day}-${chunk}`,
        });
        assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      }
      await settleNativeSoak(owner);
      const duration = performance.now() - started;
      durations[name]![day - 1] = duration;
      assert.ok(duration > 0);
      assert.ok(performance.now() < deadline, "Native route deadline exceeded");
      if (arrivals.includes(day)) await arrive(owner, day, []);
    }
    const state = await owner.withSqlClient(async (client) => {
      const result = await client.query(
        "SELECT document FROM clockgrove.partition_states WHERE timeline_id=$1 AND space_id=$2",
        [owner.scope.timelineId, owner.scope.spaceId],
      );
      assert.equal(result.rows.length, 1);
      return (
        decodeCanonicalNode(
          (result.rows[0] as { document: Parameters<typeof decodeCanonicalNode>[0] }).document,
        ) as { state: Parameters<typeof stateHash>[0] }
      ).state;
    });
    const changes = await nativeResourceChanges(owner, state, deadline);
    runs.push({
      name,
      hash: await nativeSoakSemanticHash(state, await promotionDecisions(owner)),
      boundaries: ordered,
      state: encodeCanonicalNode(publicState(state)),
      invariant: encodeCanonicalNode(nativeReferenceInvariant(state, changes.totals)),
      resourceChanges: encodeCanonicalNode(changes.totals),
    });
  }
  const differences = runs.map((run) => ({
    name: run.name,
    paths: physicalDifferences(decodeCanonicalNode(runs[0]!.state), decodeCanonicalNode(run.state)),
  }));
  await owner.reset();
  return {
    differences,
    basis: control
      ? "authored learning-off native continuous control"
      : "reference ecology and conservation equivalence",
    invariant: {
      exact: [
        "simulationTime",
        "weather",
        "environment",
        "lifecycle",
        "entity identities, static components and non-actor poses",
        "ecology fields except integration remainders",
        "process cursors",
        "resource totals minus journaled changes",
      ],
      learningDependent: [
        "actor needs, selected actions and movement",
        "food/water quantities with journaled causes",
        "ecology integration remainders",
        "wellbeing",
        "surface wear",
      ],
      reason:
        "Native decisions reread beliefs at public command boundaries (native-parity.ts:657), so learned choices can change consumption and movement. This qualification requires the reference workload to preserve identical lifecycle, time, static identity and weather across grouping plans; different survival fails. Resources must have journaled causes.",
    },
    provenance,
    durations,
    runs,
  };
}

/** Same durable terminal cut as NativeScenarioDriver.settle; discovery alone is insufficient. */
export async function settleNativeSoak(owner: NativeWorldOwner) {
  const response = await owner.request(
    `/scene/perception-passes?${new URLSearchParams(owner.scope)}&consolidation`,
    null,
  );
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const deadline = performance.now() + 30_000;
  for (;;) {
    const pending = await owner.withSqlClient(async (client) =>
      client.query(
        `SELECT consolidation_id FROM clockgrove.consolidation_jobs
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4
       AND state IN ('requested','manifested','decided') LIMIT 1`,
        [owner.scope.tenantId, owner.scope.worldId, owner.scope.timelineId, owner.scope.spaceId],
      ),
    );
    if (pending.rows.length === 0) {
      const failed = await owner.withSqlClient((client) =>
        client.query(
          `SELECT consolidation_id, failed_step, reason FROM clockgrove.consolidation_jobs
           WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4
           AND state='failed' LIMIT 1`,
          [owner.scope.tenantId, owner.scope.worldId, owner.scope.timelineId, owner.scope.spaceId],
        ),
      );
      assert.deepEqual(
        failed.rows,
        [],
        "Native consolidation executions failed; call count is unproven",
      );
      return;
    }
    assert.ok(performance.now() < deadline, "Native consolidation failed to reach a terminal cut");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Command boundary plans differ in revision and in promotion-derived ids only. A promoted command's
 * id hashes its rebased changeset, which carries the live head revision, so an entity a promotion
 * creates gets a plan-dependent decision schedule id, and each movement its decisions start has a
 * plan-dependent id. Those ids are replaced by the actor and decision time that started the
 * movement; everything else, ordinary commands' movement ids included, is compared exactly.
 */
export async function nativeSoakSemanticHash(
  state: Parameters<typeof stateHash>[0],
  promotionDecisions: readonly PromotionDecision[],
) {
  return sha256Hex(canonicalBytes(withoutPromotionIds(state, promotionDecisions)));
}

/** One recorded occurrence of a decision schedule that a promotion command created. */
export interface PromotionDecision {
  readonly scheduleId: string;
  readonly idempotencyKey: string;
  readonly dueAt: bigint;
  /** The row's tie-break key: a decision schedule's actor. */
  readonly tieBreakKey: string;
}

/**
 * Every recorded occurrence of each decision schedule a promotion command created. The creating row
 * keeps the promotion's command id; each reschedule is a new row of the same schedule.
 */
export async function promotionDecisions(owner: NativeWorldOwner): Promise<PromotionDecision[]> {
  const result = await owner.withSqlClient((client) =>
    client.query(
      `SELECT schedule_id, idempotency_key, due_at::text AS due_at, tie_break_key
         FROM clockgrove.partition_schedules
        WHERE tenant_id=$1 AND timeline_id=$2 AND partition_id=$3 AND kind='world.decision'
          AND schedule_id IN (SELECT schedule_id FROM clockgrove.partition_schedules
            WHERE tenant_id=$1 AND timeline_id=$2 AND partition_id=$3 AND kind='world.decision'
              AND starts_with(scheduled_by_command_id, $4))
        ORDER BY schedule_id, due_at`,
      [
        owner.scope.tenantId,
        owner.scope.timelineId,
        `${owner.world.birth.world.partitionId}:${owner.scope.spaceId}`,
        `${TRUSTED_ID_PREFIX}promotion:`,
      ],
    ),
  );
  return (
    result.rows as {
      schedule_id: string;
      idempotency_key: string;
      due_at: string;
      tie_break_key: string;
    }[]
  ).map((row) => ({
    scheduleId: row.schedule_id,
    idempotencyKey: row.idempotency_key,
    dueAt: BigInt(row.due_at),
    tieBreakKey: row.tie_break_key,
  }));
}

/**
 * The physical state without revision, each movement id (current or prior) that a decision in
 * `promotionDecisions` started renamed to its actor and decision time. The trace is exact: the id is
 * the one the kernel derives from that occurrence's dispatched decision command.
 */
export function withoutPromotionIds(
  state: Parameters<typeof stateHash>[0],
  promotionDecisions: readonly PromotionDecision[],
) {
  const { revision: _revision, ...physical } = publicState(state);
  const started = new Map<string, bigint>();
  for (const decision of promotionDecisions) {
    const item = {
      id: decision.scheduleId,
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      ownerPartitionId: state.partitionId,
      dueAt: decision.dueAt,
      priority: 10,
      tieBreakKey: decision.tieBreakKey,
      kind: "world.decision",
      payloadVersion: 1,
      payload: { schemaVersion: 1, objectId: decision.tieBreakKey },
      idempotencyKey: decision.idempotencyKey,
      catchUpClass: "exact",
    } as unknown as ScheduledItem<WorldScheduledPayload>;
    started.set(movementIdFor(dispatchWorldDecision(item).commandId), decision.dueAt);
  }
  return {
    ...physical,
    entities: physical.entities.map((entity) => {
      const movement = entity.movement;
      if (movement === undefined) return entity;
      const rename = (id: string) => {
        const at = started.get(id);
        return at === undefined ? id : `promotion-decision:${entity.objectId}@${at}`;
      };
      return {
        ...entity,
        movement: {
          ...movement,
          movementId: rename(movement.movementId),
          ...(movement.priorMovementId === undefined
            ? {}
            : { priorMovementId: rename(movement.priorMovementId) }),
        },
      };
    }),
  };
}

/** Uses the same structural/resource equivalence for native mode and measured cuts. */
export function nativeReferenceInvariant(
  state: Parameters<typeof stateHash>[0],
  resourceChanges: Readonly<Record<string, bigint>>,
) {
  return referenceStateInvariant(state, resourceChanges, worldResourceTotals(state));
}

export async function nativeResourceChanges(
  owner: NativeWorldOwner,
  state: Parameters<typeof stateHash>[0],
  deadline: number,
) {
  const changes = emptyResourceQuantityChanges();
  let after = "0";
  for (;;) {
    const page = await owner.withSqlClient((client) =>
      client.query(
        `SELECT partition_sequence::text AS sequence, payload->'kernelEvent' AS event
         FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
         AND space_id=$4 AND partition_sequence>$5 AND payload ? 'kernelEvent'
         ORDER BY partition_sequence LIMIT 1024`,
        [
          owner.scope.tenantId,
          owner.scope.worldId,
          owner.scope.timelineId,
          owner.scope.spaceId,
          after,
        ],
      ),
    );
    const rows = page.rows as {
      sequence: string;
      event: Parameters<typeof decodeCanonicalNode>[0];
    }[];
    if (rows.length === 0) break;
    addResourceQuantityChanges(
      changes,
      rows.map((row) => decodeCanonicalNode(row.event) as WorldSemanticEvent),
    );
    after = rows.at(-1)!.sequence;
    assert.ok(performance.now() < deadline, "Native route deadline exceeded");
  }
  assert.equal(
    checkResourceQuantityConservation(owner.world.birth.state, state, changes),
    undefined,
  );
  return changes;
}
