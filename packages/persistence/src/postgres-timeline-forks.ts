import {
  type ArtifactStore,
  AuthorizationRefusedError,
  BranchRefusedError,
  branchTimelineId,
  buildForkManifest,
  type CommittedPartitionState,
  createPartitionSnapshot,
  decodeForkRequest,
  decodePartitionState,
  encodeCanonicalNode,
  FORK_AUTHOR_GRANT,
  type ForkManifest,
  type ForkManifestInput,
  type ForkRefusalCode,
  ForkRefusedError,
  type ForkRequest,
  type ForkResult,
  type ForkScheduleOrigin,
  forkCommandId,
  forkManifestHash,
  forkPauseBoundMs,
  forkRequestBytes,
  isForkRefusalCode,
  MAX_BRANCHES_PER_WORLD,
  mintAuthorityDecisionId,
  type RuntimeAuthorizationContext,
  readdressBranchDocument,
  SnapshotLegacyStateError,
  SnapshotNotQuiescentError,
  type SnapshotRef,
  scheduleQueueHash,
  snapshotCompatibility,
  type TimelineClockPolicy,
  WORLD_KERNEL_EVENT_TYPES,
  type WorldPartitionScope,
  worldStateHash,
} from "@clockgrove/application";
import {
  type AttributionIntent,
  type AuthorityDecisionInputs,
  constructActorAddress,
  decodeOpaqueId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";

import { PostgreSqlSnapshotStore, readCommittedPartition } from "./postgres-snapshots.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import { readTimelineClockPolicy } from "./postgres-world-command.js";

/** Test-only fault points: after the barrier's locks, after the base snapshots, before the manifest. */
export type ForkFailurePoint = "barrier" | "snapshot" | "manifest";

type Row = Readonly<Record<string, unknown>>;

interface Fork {
  readonly request: ForkRequest;
  readonly context: TrustedExecutionContext;
  readonly commandId: string;
  readonly branchId: string;
  readonly own: RuntimeAuthorizationContext;
  readonly attribution: AttributionIntent;
}

interface Cut {
  readonly documentHeads: ForkManifest["documentHeads"];
  readonly policyAdoptions: ForkManifest["policyAdoptions"];
  readonly heads: readonly Readonly<
    Record<
      | "partitionId"
      | "spaceId"
      | "headSequence"
      | "routingEpoch"
      | "stateRevision"
      | "simulationTime"
      | "stateHash",
      string
    >
  >[];
  readonly cognitiveHeads: readonly Readonly<
    Record<"actorId" | "actorSequence" | "eventId" | "commandId", string>
  >[];
  readonly beliefs: readonly Readonly<Record<"actorId" | "beliefId" | "revision", string>>[];
  readonly cursors: readonly Readonly<Record<"partitionId" | "coveredSequence", string>>[];
  readonly scheduleOrigins: Readonly<Record<string, readonly ForkScheduleOrigin[]>>;
  readonly pack: Readonly<Record<"packId" | "packVersion" | "contentHash", string>>;
  readonly physicalMembershipHash: string;
  readonly ruleBaseline: NonNullable<ForkManifest["ruleBaseline"]>;
  readonly snapshot: string;
}

interface Barrier {
  readonly cut: Cut;
  readonly partitions: readonly Readonly<{
    head: Cut["heads"][number];
    scope: WorldPartitionScope;
    read: CommittedPartitionState;
    policy: TimelineClockPolicy;
  }>[];
  readonly pauseMs: number;
}

/** The barrier could not drain within the bound. */
class BarrierTimeout extends Error {}

const TIMEOUT_CODES: readonly unknown[] = ["57014", "55P03"];
const codeOf = (error: unknown) => (error as { readonly code?: unknown } | null)?.code;

// One statement, so one database snapshot: the snapshot it reports is the one it read. Heads are the
// partitions holding state; a route-only partition (a head without a state row) has nothing to fork.
const CUT = `SELECT jsonb_build_object(
  'heads', (SELECT coalesce(jsonb_agg(jsonb_build_object('partitionId', head.partition_id,
      'spaceId', head.space_id, 'headSequence', head.head_sequence::text,
      'routingEpoch', head.routing_epoch::text, 'stateRevision', state.revision::text,
      'simulationTime', state.simulation_time::text, 'stateHash', state.state_hash)
      ORDER BY head.partition_id), '[]')
     FROM clockgrove.timeline_partitions AS head
     JOIN clockgrove.partition_states AS state USING (tenant_id, world_id, timeline_id, partition_id)
    WHERE head.tenant_id = $1 AND head.world_id = $2 AND head.timeline_id = $3),
  'cognitiveHeads', (SELECT coalesce(jsonb_agg(jsonb_build_object('actorId', actor_id,
      'actorSequence', actor_sequence::text, 'eventId', event_id, 'commandId', command_id)), '[]')
     FROM (SELECT DISTINCT ON (actor_id) actor_id, actor_sequence, event_id, command_id
             FROM clockgrove.cognitive_events
            WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3
            ORDER BY actor_id, actor_sequence DESC) AS head),
  'beliefs', (SELECT coalesce(jsonb_agg(jsonb_build_object('actorId', actor_id, 'beliefId', belief_id,
      'revision', revision::text)), '[]')
     FROM clockgrove.actor_beliefs WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3),
  'documentHeads', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'documentId', doc.document_id, 'version', doc.current_version)), '[]')
     FROM clockgrove.actor_documents doc
     JOIN clockgrove.actor_document_versions ver
       ON (ver.tenant_id,ver.document_id,ver.version)=(doc.tenant_id,doc.document_id,doc.current_version)
    WHERE doc.tenant_id=$1 AND doc.world_id=$2 AND doc.timeline_id=$3
      AND doc.session_id IS NULL AND doc.kind <> 'field-guide'),
  'policyAdoptions', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'bindingId', binding.binding_id, 'retired', retirement.binding_id IS NOT NULL)), '[]')
     FROM clockgrove.actor_policy_bindings binding
     LEFT JOIN clockgrove.actor_policy_retirements retirement USING (tenant_id,binding_id)
    WHERE binding.tenant_id=$1 AND binding.world_id=$2 AND binding.timeline_id=$3),
  'cursors', (SELECT coalesce(jsonb_agg(jsonb_build_object('partitionId', partition_id,
      'coveredSequence', covered_sequence::text)), '[]')
     FROM clockgrove.perception_cursors WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3),
  'ruleBaseline', jsonb_build_object(
    'controls', (SELECT coalesce(jsonb_agg(jsonb_build_object('ruleId', setting.rule_id,
          'enabled', setting.enabled) ORDER BY setting.rule_id), '[]')
      FROM (SELECT DISTINCT ON (coalesce(payload->>'ruleId','')) payload->>'ruleId' AS rule_id,
              (payload->>'enabled')::boolean AS enabled
            FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
              AND event_type='RuleControlChanged'
            ORDER BY coalesce(payload->>'ruleId',''), journal_position DESC) AS setting),
    'incomplete', (SELECT coalesce(jsonb_agg(head.partition_id ORDER BY head.partition_id),'[]')
      FROM clockgrove.timeline_partitions head
      LEFT JOIN clockgrove.rule_pass_cursors cursor USING (tenant_id, world_id, timeline_id, partition_id)
      WHERE head.tenant_id=$1 AND head.world_id=$2 AND head.timeline_id=$3 AND (
        cursor.carry ? 'held' OR EXISTS (SELECT 1 FROM clockgrove.rule_firings firing
          WHERE firing.tenant_id=$1 AND firing.world_id=$2 AND firing.timeline_id=$3
            AND firing.partition_id=head.partition_id AND firing.disposition='pending')
        OR (EXISTS (SELECT 1 FROM clockgrove_birth.pack_installations install
            JOIN clockgrove_birth.pack_artifact_resources resource USING (tenant_id,pack_id,pack_version)
            WHERE install.tenant_id=$1 AND install.world_id=$2 AND resource.resource_kind='rules')
          AND EXISTS (SELECT 1 FROM clockgrove.events event
            WHERE event.tenant_id=$1 AND event.world_id=$2 AND event.timeline_id=$3
              AND event.partition_id=head.partition_id AND event.partition_sequence > coalesce(cursor.covered_sequence,0)
              AND event.event_type=ANY($4::text[]))))),
    'carry', (SELECT coalesce(jsonb_object_agg(partition_id,
          jsonb_strip_nulls(jsonb_build_object('cooldowns', carry->'cooldowns','depth',carry->'depth'))), '{}')
      FROM clockgrove.rule_pass_cursors WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3)),
  'scheduleOrigins', (SELECT coalesce(jsonb_object_agg(origin.partition_id, origin.items), '{}')
     FROM (SELECT partition_id, jsonb_agg(jsonb_build_object('scheduleId', schedule_id,
                  'idempotencyKey', idempotency_key, 'commandId', scheduled_by_command_id)) AS items
             FROM clockgrove.partition_schedules
            WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND status = 'pending'
            GROUP BY partition_id) AS origin),
  'pack', (SELECT jsonb_build_object('packId', pack_id, 'packVersion', pack_version,
      'contentHash', content_hash)
     FROM clockgrove_birth.pack_installations WHERE tenant_id = $1 AND world_id = $2),
  'physicalMembershipHash', clockgrove.fork_member_hash($1,$2,$3),
  'snapshot', pg_current_snapshot()::text) AS cut`;

/**
 * Forks a world's live timeline into a branch (docs/protocols/timelines.md): a short barrier reads
 * the cut, base snapshots are written at its heads, then one transaction records the allowing
 * decision, the branch row and its manifest. Every refusal but a conflicting request is recorded
 * against the fork request ID, so a retry gives the same branch or the same refusal.
 */
export class PostgreSqlTimelineForks {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly ports: { readonly artifacts: ArtifactStore },
  ) {}

  async fork(
    context: TrustedExecutionContext,
    request: ForkRequest,
    options: { readonly failAt?: ForkFailurePoint } = {},
  ): Promise<ForkResult> {
    const fork = authorize(context, decodeForkRequest(request));
    const prepared = await this.transaction(fork, () => this.prepare(fork));
    if (typeof prepared === "string") return this.refuse(fork, prepared);
    if ("manifest" in prepared) return prepared;
    let barrier: Barrier;
    try {
      barrier = await this.barrier(fork, prepared.bound, options.failAt);
    } catch (error) {
      if (error instanceof BarrierTimeout || TIMEOUT_CODES.includes(codeOf(error)))
        return this.refuse(fork, "fork_barrier_timeout");
      throw error;
    }
    const manifest = buildForkManifest(await this.manifestInput(fork, barrier));
    if (options.failAt === "snapshot") throw new Error("fork failed after its base snapshots");
    try {
      return await this.record(fork, manifest, barrier, options.failAt === "manifest");
    } catch (error) {
      if (codeOf(error) === "CG034") return this.refuse(fork, "fork_membership_changed");
      if (codeOf(error) === "CG026") return this.refuse(fork, "branch_limit");
      throw error;
    }
  }

  /** A prior outcome, a refusal code, or the pause bound of a fork that may proceed. */
  private async prepare(
    fork: Fork,
  ): Promise<ForkResult | ForkRefusalCode | { readonly bound: number }> {
    const prior = await this.outcome(fork, false);
    if (prior !== undefined) return prior;
    const { tenantId, worldId, parentTimelineId } = fork.request;
    const live = (
      await this.client.query(
        `SELECT timeline.kind = 'live' AND timeline.state = 'active'
                  AND world.lifecycle_status = 'ready' AS live,
                (SELECT count(*) FROM clockgrove.timelines AS branch
                  WHERE branch.tenant_id = timeline.tenant_id AND branch.world_id = timeline.world_id
                    AND branch.kind = 'branch' AND branch.state <> 'archived')::integer AS branches,
                ARRAY(SELECT partition_id FROM clockgrove.partition_states AS state
                       WHERE state.tenant_id = timeline.tenant_id AND state.timeline_id = timeline.timeline_id
                       ORDER BY partition_id) AS partitions
           FROM clockgrove.timelines AS timeline
           JOIN clockgrove.worlds AS world USING (tenant_id, world_id)
          WHERE timeline.tenant_id = $1 AND timeline.world_id = $2 AND timeline.timeline_id = $3`,
        [tenantId, worldId, parentTimelineId],
      )
    ).rows[0] as Row | undefined;
    const partitions = (live?.partitions ?? []) as readonly string[];
    if (live?.live !== true || partitions.length === 0) return "fork_not_live";
    if (Number(live.branches) >= MAX_BRANCHES_PER_WORLD) return "branch_limit";
    const policies = [];
    for (const partitionId of partitions) {
      policies.push(
        await readTimelineClockPolicy(this.client, {
          tenantId,
          timelineId: parentTimelineId,
          partitionId: decodeOpaqueId(partitionId, "PartitionId"),
        }),
      );
    }
    return { bound: forkPauseBoundMs(policies) };
  }

  /**
   * Holds every live partition head, then every perception cursor, reads the cut and each partition's
   * committed state, and releases them. One deadline bounds the whole barrier: it runs from the head
   * lock request, and every statement gets only the time left (`statement_timeout`), so live is never
   * held past the bound. The recorded pause runs from the head lock request to the commit.
   */
  private async barrier(
    fork: Fork,
    bound: number,
    failAt: ForkFailurePoint | undefined,
  ): Promise<Barrier> {
    const { tenantId, worldId, parentTimelineId: timelineId } = fork.request;
    let started = 0;
    const timed: PostgreSqlClient = {
      query: async (text, values) => {
        const remaining = Math.floor(started + bound - performance.now());
        if (remaining < 1) throw new BarrierTimeout();
        await this.client.query(`SET LOCAL statement_timeout = ${remaining}`);
        return this.client.query(text, values);
      },
    };
    const read = await this.transaction(fork, async () => {
      started = performance.now();
      // The order begin_command locks heads in, so a fork and a command never deadlock.
      await timed.query(
        `SELECT partition_id FROM clockgrove.timeline_partitions
          WHERE tenant_id = $1 AND timeline_id = $2
          ORDER BY tenant_id, timeline_id, partition_id FOR UPDATE`,
        [tenantId, timelineId],
      );
      await timed.query(
        // Through the owner: 0091 lets only the world's system principal lock (or move) a cursor.
        "SELECT clockgrove.lock_perception_cursors($1, $2)",
        [tenantId, timelineId],
      );
      if (failAt === "barrier") throw new Error("fork failed at its barrier");
      const cut = (
        (await timed.query(CUT, [tenantId, worldId, timelineId, WORLD_KERNEL_EVENT_TYPES]))
          .rows[0] as { cut: Cut }
      ).cut;
      const partitions = [];
      for (const head of cut.heads) {
        const scope = {
          tenantId,
          worldId,
          timelineId,
          partitionId: decodeOpaqueId(head.partitionId, "PartitionId"),
        };
        const committed = await readCommittedPartition(timed, scope);
        if (committed === undefined) throw new TypeError("a live partition has no state");
        const policy = await readTimelineClockPolicy(timed, scope);
        partitions.push({ head, scope, read: committed, policy });
      }
      return { cut, partitions };
    });
    const pauseMs = Math.ceil(performance.now() - started);
    if (pauseMs > bound) throw new BarrierTimeout();
    return { ...read, pauseMs };
  }

  private async manifestInput(fork: Fork, barrier: Barrier): Promise<ForkManifestInput> {
    const { cut } = barrier;
    const branchTimelineId = decodeOpaqueId(fork.branchId, "TimelineId");
    const snapshots = new PostgreSqlSnapshotStore(this.client);
    const baseSnapshots = [];
    const randomState = [];
    const scheduleHashes = [];
    const partitionHeads: ForkManifestInput["partitionHeads"][number][] = [];
    for (const { head, scope, read } of barrier.partitions) {
      const decoded = decodePartitionState(read.stored, read.cognition);
      const branch = readdressBranchDocument(
        decoded,
        { ...scope, partitionId: decoded.state.partitionId },
        branchTimelineId,
      );
      partitionHeads.push({
        partitionId: scope.partitionId,
        statePartitionId: decoded.state.partitionId,
        spaceId: decodeOpaqueId(head.spaceId, "SpaceId"),
        headSequence: BigInt(head.headSequence),
        routingEpoch: BigInt(head.routingEpoch),
        stateRevision: BigInt(head.stateRevision),
        simulationTime: BigInt(head.simulationTime),
        stateHash: head.stateHash,
        branchStateHash: worldStateHash(branch.state),
      });
      randomState.push({
        partitionId: scope.partitionId,
        serialized: decoded.randomState,
      });
      let ref: SnapshotRef | undefined;
      try {
        ref = await createPartitionSnapshot(
          fork.own,
          scope,
          { snapshots, artifacts: this.ports.artifacts },
          read,
        );
      } catch (error) {
        if (
          !(error instanceof SnapshotNotQuiescentError || error instanceof SnapshotLegacyStateError)
        )
          throw error;
        ref = (await snapshots.list(fork.own, scope, read.coveredPartitionSequence)).at(-1);
      }
      scheduleHashes.push({
        partitionId: scope.partitionId,
        schedulesHash: scheduleQueueHash(decoded.schedules),
        branchSchedulesHash: scheduleQueueHash(branch.schedules),
        ...(ref?.coveredPartitionSequence === read.coveredPartitionSequence
          ? {}
          : {
              readSeed: {
                streamId: read.streamId,
                randomState: decoded.randomState,
                schedules: encodeCanonicalNode(branch.schedules),
              },
            }),
        origins: cut.scheduleOrigins[scope.partitionId] ?? [],
      });
      if (ref !== undefined)
        baseSnapshots.push({
          partitionId: scope.partitionId,
          snapshotId: ref.snapshotId,
          artifactId: ref.artifactId,
          coveredPartitionSequence: ref.coveredPartitionSequence,
          stateHash: ref.stateHash,
        });
    }
    const partitionId = (value: string) => decodeOpaqueId(value, "PartitionId");
    const beliefs = new Map<string, { beliefId: string; revision: bigint }[]>();
    for (const belief of cut.beliefs) {
      const held = beliefs.get(belief.actorId) ?? [];
      held.push({ beliefId: belief.beliefId, revision: BigInt(belief.revision) });
      beliefs.set(belief.actorId, held);
    }
    return {
      request: fork.request,
      branchTimelineId,
      physicalMembershipHash: cut.physicalMembershipHash,
      ruleBaseline: cut.ruleBaseline,
      documentHeads: cut.documentHeads,
      policyAdoptions: cut.policyAdoptions,
      partitionHeads,
      cognitiveHeads: cut.cognitiveHeads.map((head) => ({
        actorId: head.actorId,
        actorSequence: BigInt(head.actorSequence),
        eventId: head.eventId,
        commandId: head.commandId,
      })),
      beliefRevisions: [...beliefs].map(([actorId, held]) => ({ actorId, beliefs: held })),
      perceptionCursors: cut.heads.map((head) => {
        const cursor = cut.cursors.find((item) => item.partitionId === head.partitionId);
        return {
          partitionId: partitionId(head.partitionId),
          coveredSequence: cursor === undefined ? null : BigInt(cursor.coveredSequence),
        };
      }),
      randomState,
      scheduleHashes,
      pack: cut.pack,
      compatibility: { ...snapshotCompatibility(cut.pack.contentHash) },
      clockPolicies: barrier.partitions.map(({ scope, policy }) => ({
        partitionId: scope.partitionId,
        policy,
      })),
      baseSnapshots,
    };
  }

  private record(
    fork: Fork,
    manifest: ForkManifest,
    barrier: Barrier,
    failBeforeManifest: boolean,
  ): Promise<ForkResult> {
    const { tenantId, worldId, parentTimelineId, forkRequestId } = fork.request;
    return this.transaction(fork, async () => {
      const prior = await this.claim(fork);
      if (prior !== undefined) return prior;
      const decisionId = await this.decide(fork, "allow");
      await this.client.query(
        `INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, kind, state, parent_timeline_id)
         VALUES ($1, $2, $3, 'branch', 'active', $4)`,
        [tenantId, worldId, fork.branchId, parentTimelineId],
      );
      if (failBeforeManifest) throw new Error("fork failed before its manifest");
      const manifestHash = forkManifestHash(manifest);
      await this.client.query(
        `INSERT INTO clockgrove.fork_manifests (tenant_id, world_id, parent_timeline_id,
           branch_timeline_id, fork_request_id, command_id, schema_version, manifest, manifest_hash,
           barrier_pause_ms, barrier_snapshot, principal_id, authority_decision_id)
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7::jsonb, $8, $9, $10::pg_snapshot, $11, $12)`,
        [
          tenantId,
          worldId,
          parentTimelineId,
          fork.branchId,
          forkRequestId,
          fork.commandId,
          JSON.stringify(manifest),
          manifestHash,
          barrier.pauseMs,
          barrier.cut.snapshot,
          fork.own.principalId,
          decisionId,
        ],
      );
      await this.settle(fork, "committed", decisionId, {
        branchTimelineId: fork.branchId,
        manifestHash,
      });
      return {
        branchTimelineId: manifest.branchTimelineId,
        manifest,
        manifestHash,
        barrierPauseMs: barrier.pauseMs,
      };
    });
  }

  /** Records the refusal once and throws it, unless a concurrent attempt already decided the fork. */
  private async refuse(fork: Fork, code: ForkRefusalCode): Promise<ForkResult> {
    const prior = await this.transaction(fork, async () => {
      const decided = await this.claim(fork);
      if (decided !== undefined) return decided;
      await this.settle(fork, "rejected", await this.decide(fork, "deny", code), { refusal: code });
      return undefined;
    });
    if (prior !== undefined) return prior;
    throw new ForkRefusedError(code);
  }

  /** Inserts the pending receipt (or waits for a concurrent one) and returns any decided outcome. */
  private async claim(fork: Fork): Promise<ForkResult | undefined> {
    const { context } = fork;
    await this.client.query(
      `INSERT INTO clockgrove.command_receipts (tenant_id, command_id, request_hash, command_bytes,
         target_address, status, provenance, attribution, action_id, correlation_id, expected)
       VALUES ($1, $2, 'sha256:' || encode(sha256($3::bytea), 'hex'), $3::bytea, $4::jsonb, 'pending',
         'attributed', $5::jsonb, $6, $7, '{}'::jsonb)
       ON CONFLICT ON CONSTRAINT command_receipts_pkey DO NOTHING`,
      [
        fork.request.tenantId,
        fork.commandId,
        forkRequestBytes(fork.request),
        JSON.stringify(
          constructActorAddress({
            tenantId: fork.request.tenantId,
            worldId: fork.request.worldId,
            timelineId: fork.request.parentTimelineId,
            kind: "world",
            id: fork.request.worldId,
          }),
        ),
        JSON.stringify(fork.attribution),
        fork.attribution.causalRootActionId,
        context.correlationId,
      ],
    );
    return this.outcome(fork, true);
  }

  /**
   * The recorded outcome of the fork's command: its result when committed, its refusal (thrown) when
   * rejected, `fork_request_conflict` (thrown) when the ID was used for another request.
   */
  private async outcome(fork: Fork, lock: boolean): Promise<ForkResult | undefined> {
    const row = (
      await this.client.query(
        `SELECT receipt.status, receipt.command_bytes = $3::bytea AS same, decision.reason_code
           FROM clockgrove.command_receipts AS receipt
           LEFT JOIN clockgrove.authority_decisions AS decision
             ON decision.tenant_id = receipt.tenant_id
            AND decision.authority_decision_id = receipt.authority_decision_id
          WHERE receipt.tenant_id = $1 AND receipt.command_id = $2
          ${lock ? "FOR UPDATE OF receipt" : ""}`,
        [fork.request.tenantId, fork.commandId, forkRequestBytes(fork.request)],
      )
    ).rows[0] as Row | undefined;
    if (row === undefined) return undefined;
    if (row.same !== true) throw new ForkRefusedError("fork_request_conflict");
    if (row.status === "rejected") {
      if (!isForkRefusalCode(row.reason_code))
        throw new TypeError("a rejected fork records a refusal code");
      throw new ForkRefusedError(row.reason_code);
    }
    if (row.status !== "committed") return undefined;
    const stored = (
      await this.client.query(
        `SELECT branch_timeline_id, manifest, manifest_hash, barrier_pause_ms
           FROM clockgrove.fork_manifests cut
           JOIN clockgrove.timelines branch ON (branch.tenant_id,branch.world_id,branch.timeline_id) =
             (cut.tenant_id,cut.world_id,cut.branch_timeline_id)
          WHERE cut.tenant_id = $1 AND cut.command_id = $2 AND branch.retired_at IS NULL`,
        [fork.request.tenantId, fork.commandId],
      )
    ).rows[0] as Row | undefined;
    if (stored === undefined) {
      const { rows } = await this.client.query(
        "SELECT 1 FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND retired_at IS NULL",
        [fork.request.tenantId, fork.request.worldId, fork.branchId],
      );
      // A retained live receipt still reserves this request ID after its preview is retired.
      if (!rows.length) throw new BranchRefusedError("timeline_missing");
      throw new TypeError("a committed fork has its manifest");
    }
    return {
      branchTimelineId: decodeOpaqueId(stored.branch_timeline_id, "TimelineId"),
      manifest: stored.manifest as ForkManifest,
      manifestHash: String(stored.manifest_hash),
      barrierPauseMs: Number(stored.barrier_pause_ms),
    };
  }

  private async decide(
    fork: Fork,
    outcome: "allow" | "deny",
    reasonCode?: ForkRefusalCode,
  ): Promise<string> {
    const { context } = fork;
    const decisionId = mintAuthorityDecisionId(decodeOpaqueId(fork.commandId, "CommandId"));
    const inputs: AuthorityDecisionInputs = {
      principalId: context.principalId,
      ...(context.worldMembershipId === undefined
        ? {}
        : { worldMembershipId: context.worldMembershipId }),
      roles: context.roles,
      grants: context.grants,
      privacyCeiling: context.privacyCeiling,
      callerKind: context.callerKind,
      authentication: context.authentication,
    };
    await this.client.query(
      `INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id,
         outcome, world_id, timeline_id, action_id, attribution, inputs, reason_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10)`,
      [
        fork.request.tenantId,
        decisionId,
        fork.commandId,
        outcome,
        fork.request.worldId,
        fork.request.parentTimelineId,
        fork.attribution.causalRootActionId,
        JSON.stringify(fork.attribution),
        JSON.stringify(inputs),
        reasonCode ?? null,
      ],
    );
    return decisionId;
  }

  private async settle(
    fork: Fork,
    status: "committed" | "rejected",
    decisionId: string,
    result: object,
  ): Promise<void> {
    await this.client.query(
      `UPDATE clockgrove.command_receipts
          SET status = $3, authority_decision_id = $4, result = $5::jsonb,
              committed_at = statement_timestamp()
        WHERE tenant_id = $1 AND command_id = $2`,
      [fork.request.tenantId, fork.commandId, status, decisionId, JSON.stringify(result)],
    );
  }

  /** Under the forking principal's own ceiling, which holds private_cognition (see `authorize`). */
  private transaction<T>(fork: Fork, operation: () => Promise<T>): Promise<T> {
    return withClientTransaction(this.client, { authorization: fork.own }, operation);
  }
}

function authorize(context: TrustedExecutionContext, request: ForkRequest): Fork {
  if (
    context.tenantId !== request.tenantId ||
    context.worldId !== request.worldId ||
    context.timelineId !== request.parentTimelineId ||
    context.worldMembershipId === undefined ||
    !context.grants.some((grant) => grant === FORK_AUTHOR_GRANT) ||
    // The cut and the manifest returned name cognitive events and belief revisions.
    !context.privacyCeiling.allowedCategories.includes("private_cognition")
  ) {
    throw new AuthorizationRefusedError(
      `forking needs a world membership with ${FORK_AUTHOR_GRANT} and a private_cognition ceiling on the live timeline`,
    );
  }
  const commandId = forkCommandId(request.forkRequestId);
  const own: RuntimeAuthorizationContext = {
    tenantId: context.tenantId,
    principalId: context.principalId,
    privacyCeiling: context.privacyCeiling,
    callerKind: context.callerKind,
    authentication: context.authentication,
  };
  return {
    request,
    context,
    commandId,
    branchId: branchTimelineId(request),
    own,
    attribution: {
      principalId: context.principalId,
      worldMembershipId: context.worldMembershipId,
      effectiveActorId: context.principalId,
      causalRootActionId: decodeOpaqueId(`action:${commandId}`, "ActionId"),
    },
  };
}
