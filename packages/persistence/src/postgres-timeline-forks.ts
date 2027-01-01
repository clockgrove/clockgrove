import {
  type ArtifactStore,
  AuthorizationRefusedError,
  BranchRefusedError,
  branchTimelineId,
  buildForkManifest,
  type CommittedPartitionState,
  canonicalBytes,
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
  forkedClockPolicy,
  forkManifestHash,
  forkPauseBoundMs,
  forkRequestBytes,
  isForkRefusalCode,
  JournalRouteNotFoundError,
  MAX_BRANCHES_PER_WORLD,
  mintAuthorityDecisionId,
  preparePartitionSnapshot,
  previewPairForkRequestId,
  type RuntimeAuthorizationContext,
  readdressBranchDocument,
  SnapshotLegacyStateError,
  SnapshotNotQuiescentError,
  type SnapshotRef,
  scheduleQueueHash,
  snapshotCompatibility,
  type TimelineClockPolicy,
  VISITOR_REPLAYED_TYPES,
  verifyExperimentalForkBase,
  verifyPreviewControlCut,
  WORLD_KERNEL_EVENT_TYPES,
  type WorldPartitionScope,
  worldStateHash,
} from "@clockgrove/application";
import {
  type AttributionIntent,
  type AuthorityDecisionInputs,
  type CreatePreviewPair,
  constructActorAddress,
  decodeOpaqueId,
  type PreviewPairHandles,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlArtifactStore } from "./postgres-artifacts.js";
import { decodePartitionCognitionRow } from "./postgres-partition-cognition.js";
import { decodePendingScheduleRow } from "./postgres-schedules.js";
import {
  committedPartitionOf,
  PostgreSqlSnapshotStore,
  readCommittedPartitionRows,
} from "./postgres-snapshots.js";
import type { PostgreSqlBranchTimelines } from "./postgres-timeline-branches.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import { CLOCK_POLICY_COLUMNS, clockPolicyOf } from "./postgres-world-command.js";
import { sha256Hex } from "./r2-bucket.js";

/** Test-only fault points: after the barrier's locks, after the base snapshots, before the manifest. */
export type ForkFailurePoint = "barrier" | "snapshot" | "manifest";

type Row = Readonly<Record<string, unknown>>;

interface Fork {
  readonly copyOnly: boolean;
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

/** One partition's rows as `clockgrove.fork_barrier` reads them under the barrier's locks. */
interface PartitionRead {
  readonly cognition: readonly unknown[];
  readonly schedules: readonly unknown[];
  readonly policy: readonly unknown[];
}

/** The barrier could not drain within the bound. */
class BarrierTimeout extends Error {}

const TIMEOUT_CODES: readonly unknown[] = ["57014", "55P03"];
const codeOf = (error: unknown) => (error as { readonly code?: unknown } | null)?.code;

function publicationRefusal(error: unknown): ForkRefusalCode {
  switch (codeOf(error)) {
    case "CG026":
      return "branch_limit";
    case "CG034":
      return "fork_membership_changed";
    case "CG056":
      return "fork_player_joined";
    case "CG057":
      return "fork_player_brought";
    default:
      throw error;
  }
}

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
    return this.create(authorize(context, decodeForkRequest(request)), options);
  }

  /** An owner without inspector access can locate their own act by its command receipt. */
  async copyPoint(context: TrustedExecutionContext, commandId: string): Promise<string> {
    return withClientTransaction(this.client, { authorization: context }, async () => {
      const { rows } = await this.client.query(
        `SELECT journal_position::text AS position FROM clockgrove.events
         WHERE (tenant_id,world_id,timeline_id,space_id,command_id,principal_id)=($1,$2,$3,$4,$6,$7)
           AND privacy_class='public_scene' AND clockgrove.fork_point_owner($1,$2,$3,$4,$5)
         ORDER BY journal_position LIMIT 1`,
        [
          context.tenantId,
          context.worldId,
          context.timelineId,
          context.spaceId,
          context.worldMembershipId,
          commandId,
          context.principalId,
        ],
      );
      if (!rows.length) throw new AuthorizationRefusedError("owner command unavailable");
      return (rows[0] as { position: string }).position;
    });
  }

  /** The owner gets an address only. The cut and its private evidence stay inside storage. */
  async openCopy(context: TrustedExecutionContext, request: ForkRequest) {
    const fork = authorize(context, decodeForkRequest(request), true);
    return (await this.create(fork, {})).branchTimelineId;
  }

  private async create(
    fork: Fork,
    options: { readonly failAt?: ForkFailurePoint },
  ): Promise<ForkResult> {
    const prepared = await this.transaction(
      fork,
      async () => (await this.outcome(fork, false)) ?? (await this.prepare(fork, 1)),
    );
    if (typeof prepared === "string") return this.refuse(fork, prepared);
    if ("manifest" in prepared) return prepared;
    let barrier: Barrier;
    try {
      if (fork.request.journalPosition !== undefined) {
        const point = await this.historicalBarrier(fork, fork.request.journalPosition);
        if (!point) return this.refuse(fork, "fork_point_unavailable");
        barrier = point;
      } else {
        barrier = await this.barrier(fork, prepared.bound, options.failAt);
      }
    } catch (error) {
      if (error instanceof BarrierTimeout || TIMEOUT_CODES.includes(codeOf(error)))
        return this.refuse(fork, "fork_barrier_timeout");
      throw error;
    }
    const manifest = buildForkManifest(
      this.manifestInput(fork, barrier, await this.baseSnapshots(fork, barrier)),
    );
    if (
      fork.request.journalPosition !== undefined &&
      manifest.partitionHeads.some(
        (head) =>
          !manifest.baseSnapshots.some(
            (snapshot) =>
              snapshot.partitionId === head.partitionId &&
              snapshot.coveredPartitionSequence === head.headSequence,
          ),
      )
    ) {
      return this.refuse(fork, "fork_point_unavailable");
    }
    if (options.failAt === "snapshot") throw new Error("fork failed after its base snapshots");
    try {
      return await this.transaction(fork, () =>
        this.record(fork, manifest, barrier, options.failAt === "manifest"),
      );
    } catch (error) {
      return this.refuse(fork, publicationRefusal(error));
    }
  }

  /** One live cut, two ordinary branch identities, and one publication transaction. */
  async forkPair(
    context: TrustedExecutionContext,
    input: CreatePreviewPair,
    origin?:
      | { workflowKey: string }
      | {
          retained?: Pick<PostgreSqlBranchTimelines, "retainedExperimentManifests">;
          original: Pick<ForkResult, "branchTimelineId" | "manifest" | "manifestHash">;
          control: Pick<ForkResult, "branchTimelineId" | "manifestHash">;
        },
  ): Promise<PreviewPairHandles> {
    const { scope, pairId } = input;
    const experiment = origin && "original" in origin ? origin : undefined;
    const workflowKey = origin && "workflowKey" in origin ? origin.workflowKey : undefined;
    if (context.spaceId !== scope.spaceId || !context.worldMembershipId)
      throw new AuthorizationRefusedError("current live author required");
    const key =
      workflowKey ??
      (await sha256Hex(
        canonicalBytes([
          ...(experiment ? ["experimental-reexecution"] : []),
          context.principalId,
          context.worldMembershipId,
          scope,
          pairId,
        ]),
      ));
    const side = (role: "preview" | "control") =>
      authorize(context, {
        version: 1,
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        parentTimelineId: scope.timelineId,
        ...(input.modelCallLimit === undefined ? {} : { modelCallLimit: input.modelCallLimit }),
        forkRequestId: previewPairForkRequestId(
          key,
          role,
          workflowKey === undefined ? experiment !== undefined : "workflow",
        ),
      });
    const preview = side("preview");
    const control = side("control");
    const locked = <T>(action: () => Promise<T>) =>
      this.transaction(preview, async () => {
        await this.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          "preview-pair:" + key,
        ]);
        const member = await this.client.query(
          "SELECT 1 WHERE clockgrove.lock_preview_pair_author($1,$2,$3,$4,$5)",
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
            context.worldMembershipId,
          ],
        );
        if (!member.rows.length)
          throw new AuthorizationRefusedError("current live author required");
        if (experiment) {
          const sources = await this.client.query(
            `SELECT 1 FROM unnest($6::text[]) AS b(timeline)
            CROSS JOIN LATERAL clockgrove.preview_comparison_access($1,$2,$3,$4,$5,b.timeline) a
            WHERE a.private_evidence AND a.public_evidence AND (b.timeline<>$7 OR a.without_changeset)`,
            [
              scope.tenantId,
              scope.worldId,
              scope.timelineId,
              scope.spaceId,
              context.worldMembershipId,
              [experiment.original.branchTimelineId, experiment.control.branchTimelineId],
              experiment.control.branchTimelineId,
            ],
          );
          if (sources.rows.length !== 2)
            throw new AuthorizationRefusedError("original comparison withheld");
        }
        return action();
      });
    const recorded = async (): Promise<PreviewPairHandles | undefined> => {
      const edited = await this.outcome(preview, false);
      const unchanged = await this.outcome(control, false);
      if (!edited && !unchanged) return;
      if (
        !edited ||
        !unchanged ||
        edited.branchTimelineId !== preview.branchId ||
        unchanged.branchTimelineId !== control.branchId ||
        edited.manifest.parentTimelineId !== scope.timelineId ||
        edited.manifest.forkRequestId !== preview.request.forkRequestId ||
        unchanged.manifest.forkRequestId !== control.request.forkRequestId
      )
        throw new BranchRefusedError("branch_base_mismatch");
      verifyPreviewControlCut(scope, edited, unchanged);
      if (experiment) verifyExperimentalForkBase(scope, experiment.original, edited);
      const source = await this.client.query(
        `SELECT f.barrier_snapshot::text AS snapshot FROM clockgrove.fork_manifests f JOIN clockgrove.authority_decisions d
          USING (tenant_id,world_id,command_id,authority_decision_id)
         WHERE f.tenant_id=$1 AND f.world_id=$2 AND f.parent_timeline_id=$3 AND f.branch_timeline_id=ANY($4::text[])
           AND f.principal_id=$5 AND d.timeline_id=$3 AND d.inputs->>'principalId'=$5
           AND d.inputs->>'worldMembershipId'=$6 AND d.outcome='allow'
         GROUP BY f.barrier_snapshot::text HAVING count(*)=2`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          [preview.branchId, control.branchId],
          context.principalId,
          context.worldMembershipId,
        ],
      );
      if (source.rows.length !== 1) throw new BranchRefusedError("branch_base_mismatch");
      if (
        experiment?.retained &&
        (source.rows[0] as Row).snapshot !==
          (await this.retainedSnapshot(preview, experiment.original, experiment.control))
      )
        throw new BranchRefusedError("branch_base_mismatch");
      return {
        version: 1,
        pairId,
        previewTimelineId: edited.branchTimelineId,
        controlTimelineId: unchanged.branchTimelineId,
      };
    };
    const ready = await locked(async () => {
      const prior = await recorded();
      return prior ?? (await this.prepare(preview, 2));
    });
    if (typeof ready !== "string" && "pairId" in ready) return ready;
    const rejected = async (code: ForkRefusalCode) => {
      const raced = await locked(async () => {
        const prior = await recorded();
        if (prior) return prior;
        for (const fork of [preview, control]) {
          await this.claim(fork);
          await this.settle(fork, "rejected", await this.decide(fork, "deny", code), {
            refusal: code,
          });
        }
        return undefined;
      });
      if (raced) return raced;
      throw new ForkRefusedError(code);
    };
    if (typeof ready === "string") return rejected(ready);
    const capture = async () => {
      if (experiment?.retained) {
        const manifests = await experiment.retained.retainedExperimentManifests(
          context,
          { ...scope, timelineId: experiment.original.branchTimelineId },
          experiment.original.manifestHash,
          [preview.request, control.request],
        );
        return {
          manifests,
          publicationBarrier: async () => ({
            cut: {
              snapshot: await this.retainedSnapshot(
                preview,
                experiment.original,
                experiment.control,
              ),
            },
            pauseMs: 0,
          }),
        };
      }
      const barrier = await this.barrier(preview, ready.bound, undefined);
      const snapshots = await this.baseSnapshots(preview, barrier);
      const manifests = [
        buildForkManifest(this.manifestInput(preview, barrier, snapshots)),
        buildForkManifest(this.manifestInput(control, barrier, snapshots)),
      ] as const;
      return { manifests, publicationBarrier: async () => barrier };
    };
    let cut: Awaited<ReturnType<typeof capture>>;
    try {
      cut = await capture();
    } catch (error) {
      if (error instanceof BarrierTimeout || TIMEOUT_CODES.includes(codeOf(error)))
        return rejected("fork_barrier_timeout");
      throw error;
    }
    const [left, right] = cut.manifests;
    try {
      return await locked(async () => {
        const prior = await recorded();
        if (prior) return prior;
        if (experiment) {
          for (const manifest of [left, right])
            verifyExperimentalForkBase(scope, experiment.original, {
              branchTimelineId: manifest.branchTimelineId,
              manifest,
              manifestHash: forkManifestHash(manifest),
            });
        }
        const barrier = await cut.publicationBarrier();
        await this.record(preview, left, barrier, false);
        await this.record(control, right, barrier, false);
        const handles = await recorded();
        if (!handles) throw new BranchRefusedError("branch_base_mismatch");
        return handles;
      });
    } catch (error) {
      return rejected(publicationRefusal(error));
    }
  }

  /** Lock both retained sources while inserting their successors. Clock and cognition share the original cut. */
  private async retainedSnapshot(
    fork: Fork,
    original: Pick<ForkResult, "branchTimelineId" | "manifest" | "manifestHash">,
    control: Pick<ForkResult, "branchTimelineId" | "manifestHash">,
  ): Promise<string> {
    const { tenantId, worldId, parentTimelineId } = fork.request;
    const { rows } = await this.client.query(
      `SELECT branch.timeline_id, f.manifest_hash, f.barrier_snapshot::text AS snapshot
       FROM clockgrove.timelines branch JOIN clockgrove.fork_manifests f
         ON (f.tenant_id,f.world_id,f.branch_timeline_id)=(branch.tenant_id,branch.world_id,branch.timeline_id)
       JOIN clockgrove_birth.pack_installations pack ON (pack.tenant_id,pack.world_id)=(branch.tenant_id,branch.world_id)
       WHERE (branch.tenant_id,branch.world_id,branch.parent_timeline_id) = ($1,$2,$3)
         AND branch.timeline_id=ANY($4::text[]) AND branch.kind='branch' AND branch.state='active'
         AND branch.retired_at IS NULL AND (pack.pack_id,pack.pack_version,pack.content_hash)=($5,$6,$7)
       ORDER BY branch.timeline_id FOR SHARE OF branch`,
      [
        tenantId,
        worldId,
        parentTimelineId,
        [original.branchTimelineId, control.branchTimelineId],
        original.manifest.pack.packId,
        original.manifest.pack.packVersion,
        original.manifest.pack.contentHash,
      ],
    );
    const source = (rows as Row[]).find((row) => row.timeline_id === original.branchTimelineId);
    const sibling = (rows as Row[]).find((row) => row.timeline_id === control.branchTimelineId);
    if (
      rows.length !== 2 ||
      sibling?.manifest_hash !== control.manifestHash ||
      source?.snapshot !== sibling?.snapshot ||
      source?.manifest_hash !== original.manifestHash ||
      typeof source.snapshot !== "string"
    )
      throw new BranchRefusedError("branch_base_mismatch");
    // A changeset admission takes FOR UPDATE on its branch. Re-read the no-change control
    // after obtaining both share locks so a competing admission cannot slip between reads.
    const access = await this.client.query(
      `SELECT 1 FROM clockgrove.preview_comparison_access($1,$2,$3,$4,$5,$6)
        WHERE private_evidence AND public_evidence AND without_changeset`,
      [
        tenantId,
        worldId,
        parentTimelineId,
        fork.context.spaceId,
        fork.context.worldMembershipId,
        control.branchTimelineId,
      ],
    );
    if (!access.rows.length) throw new BranchRefusedError("branch_base_mismatch");
    return source.snapshot;
  }

  /** Check live readiness and capacity before blocking live writers for a new cut. */
  private async prepare(
    fork: Fork,
    requiredSlots: number,
  ): Promise<ForkRefusalCode | { readonly bound: number }> {
    const { tenantId, worldId, parentTimelineId } = fork.request;
    await this.client.query("SELECT clockgrove.close_idle_copies($1,$2)", [tenantId, worldId]);
    const live = (
      await this.client.query(
        `SELECT timeline.kind = 'live' AND timeline.state = 'active'
                  AND world.lifecycle_status = 'ready' AS live,
                clockgrove.fork_journal_intact($1,$2,$3) AS intact,
                (SELECT count(*) FROM clockgrove.timelines AS branch
                  WHERE branch.tenant_id = timeline.tenant_id AND branch.world_id = timeline.world_id
                    AND branch.kind = 'branch' AND branch.state <> 'archived')::integer AS branches,
                (SELECT jsonb_agg(policy) FROM (
                   SELECT ${CLOCK_POLICY_COLUMNS}
                     FROM clockgrove.partition_states AS state
                     LEFT JOIN clockgrove_birth.world_birth_states AS birth USING (tenant_id, world_id, timeline_id)
                    WHERE state.tenant_id = timeline.tenant_id AND state.timeline_id = timeline.timeline_id
                ) policy) AS policies
           FROM clockgrove.timelines AS timeline
           JOIN clockgrove.worlds AS world USING (tenant_id, world_id)
          WHERE timeline.tenant_id = $1 AND timeline.world_id = $2 AND timeline.timeline_id = $3`,
        [tenantId, worldId, parentTimelineId],
      )
    ).rows[0] as Row | undefined;
    const policies = (live?.policies ?? []) as readonly Row[];
    if (live?.live !== true || policies.length === 0) return "fork_not_live";
    if (Number(live.branches) + requiredSlots > MAX_BRANCHES_PER_WORLD) return "branch_limit";
    if (live.intact !== true) return "fork_point_unavailable";
    return { bound: forkPauseBoundMs(policies.map(clockPolicyOf)) };
  }

  /**
   * Holds every live partition head, then every perception cursor, reads the cut and each partition's
   * committed state, and releases them. One deadline bounds the whole barrier: it runs from the head
   * lock request, and every statement gets only the time left (`statement_timeout`), so live is never
   * held past the bound. The recorded pause runs from the head lock request to the commit. The locks
   * and cut are one call. A second statement reads every locked state before commit.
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
      // One call locks the heads in begin_command's order, so a fork and a command never deadlock,
      // then the cursors, and reads the cut and each partition's cognition, schedules and clock
      // policy (db/schema/08_cognition.sql).
      const { barrier } = (
        await timed.query("SELECT clockgrove.fork_barrier($1, $2, $3, $4) AS barrier", [
          tenantId,
          worldId,
          timelineId,
          [...WORLD_KERNEL_EVENT_TYPES, ...VISITOR_REPLAYED_TYPES],
        ])
      ).rows[0] as { barrier: { cut: Cut; partitions: readonly PartitionRead[] } };
      if (failAt === "barrier") throw new Error("fork failed at its barrier");
      const ids = barrier.cut.heads.map((head) => head.partitionId);
      const rows = await readCommittedPartitionRows(timed, {
        tenantId,
        worldId,
        timelineId,
        partitionIds: ids,
      });
      const states = Map.groupBy(rows, (row) => (row as Row).partition_id);
      return this.decodeBarrier(fork, barrier, (scope) => states.get(scope.partitionId) ?? []);
    });
    const pauseMs = Math.ceil(performance.now() - started);
    if (pauseMs > bound) throw new BarrierTimeout();
    return { ...read, pauseMs };
  }

  private async historicalBarrier(fork: Fork, position: string): Promise<Barrier | undefined> {
    const barrier = await this.transaction(fork, async () => {
      const { rows } = await this.client.query(
        // Recheck document versions under the caller's current visibility, including erasure.
        `WITH inspected AS MATERIALIZED (SELECT clockgrove.inspect_fork_point($1,$2,$3,$4,$5,$6) AS point)
         SELECT jsonb_set(point, '{cut,documentHeads}', (
           SELECT coalesce(jsonb_agg(head), '[]') FROM jsonb_array_elements(point #> '{cut,documentHeads}') head
           JOIN clockgrove.actor_document_versions v
             ON (v.tenant_id,v.document_id,v.version)=($1,head->>'documentId',(head->>'version')::integer)
         )) AS point FROM inspected`,
        [...ownerScope(fork), position],
      );
      return (
        rows[0] as {
          point: {
            cut: Cut;
            partitions: readonly PartitionRead[];
            states: Record<string, unknown>;
          } | null;
        }
      ).point;
    });
    if (!barrier?.states || barrier.cut.ruleBaseline.incomplete.length) return;
    const decoded = this.decodeBarrier(fork, barrier, (scope) => [
      barrier.states[scope.partitionId],
    ]);
    if (
      decoded.partitions.some(
        ({ read, head }) =>
          read.continuationOpen || read.coveredPartitionSequence !== BigInt(head.headSequence),
      )
    )
      return;
    return { ...decoded, pauseMs: 0 };
  }

  private decodeBarrier(
    fork: Fork,
    barrier: { cut: Cut; partitions: readonly PartitionRead[] },
    stateRows: (scope: WorldPartitionScope) => readonly unknown[],
  ) {
    const { tenantId, worldId, parentTimelineId: timelineId } = fork.request;
    const { cut, partitions: reads } = barrier;

    const partitions = [];
    for (const [index, head] of cut.heads.entries()) {
      const scope = {
        tenantId,
        worldId,
        timelineId,
        partitionId: decodeOpaqueId(head.partitionId, "PartitionId"),
      };
      const read = reads[index];
      const rows = stateRows(scope);
      if (read === undefined || rows.length === 0)
        throw new TypeError("a live partition has no state");
      if (read.policy.length !== 1) throw new JournalRouteNotFoundError(scope.partitionId);
      const cognition = read.cognition[0];
      partitions.push({
        head,
        scope,
        read: committedPartitionOf(
          rows,
          cognition === undefined ? undefined : decodePartitionCognitionRow(cognition),
          read.schedules.map(decodePendingScheduleRow),
        ),
        policy: clockPolicyOf(read.policy[0] as Row),
      });
    }
    return { cut, partitions };
  }

  private async baseSnapshots(fork: Fork, barrier: Barrier) {
    const prepared = [];
    const earlier = [];
    for (const { scope, read } of barrier.partitions) {
      try {
        prepared.push(preparePartitionSnapshot(scope, read));
      } catch (error) {
        if (
          !(error instanceof SnapshotNotQuiescentError || error instanceof SnapshotLegacyStateError)
        )
          throw error;
        earlier.push(read);
      }
    }
    const { artifacts } = this.ports;
    if (artifacts instanceof PostgreSqlArtifactStore)
      await artifacts.putForkArtifacts(
        fork.own,
        prepared.map((item) => item.artifact),
      );
    else await Promise.all(prepared.map(({ artifact }) => artifacts.put(fork.own, artifact)));
    const { tenantId, worldId, parentTimelineId: timelineId } = fork.request;
    return new PostgreSqlSnapshotStore(this.client).recordHeads(
      fork.own,
      { tenantId, worldId, timelineId },
      prepared,
      earlier,
    );
  }

  private manifestInput(
    fork: Fork,
    barrier: Barrier,
    snapshots: ReadonlyMap<string, SnapshotRef>,
  ): ForkManifestInput {
    const { cut } = barrier;
    const branchTimelineId = decodeOpaqueId(fork.branchId, "TimelineId");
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
      const ref = snapshots.get(head.partitionId);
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
        policy: forkedClockPolicy(policy),
      })),
      baseSnapshots,
    };
  }

  /** Called in the enclosing single-fork or paired publication transaction. */
  private async record(
    fork: Fork,
    manifest: ForkManifest,
    barrier: { readonly cut: Pick<Cut, "snapshot">; readonly pauseMs: number },
    failBeforeManifest: boolean,
  ): Promise<ForkResult> {
    const { tenantId, worldId, parentTimelineId, forkRequestId } = fork.request;
    const prior = await this.claim(fork);
    if (prior !== undefined) return prior;
    const decisionId = await this.decide(fork, "allow");
    await this.client.query(
      `INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, kind, state, parent_timeline_id, copy_active_at)
         VALUES ($1, $2, $3, 'branch', 'active', $4, CASE WHEN $5 THEN statement_timestamp() END)`,
      [
        tenantId,
        worldId,
        fork.branchId,
        parentTimelineId,
        fork.request.journalPosition !== undefined,
      ],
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

  /** Lock the live membership before any private read, including on retries. */
  private transaction<T>(fork: Fork, operation: () => Promise<T>): Promise<T> {
    return withClientTransaction(this.client, { authorization: fork.own }, async () => {
      if (fork.request.journalPosition !== undefined) {
        const { rows } = await this.client.query(
          `SELECT 1 WHERE clockgrove.fork_point_owner($1,$2,$3,$4,$5)
            AND ($6 OR ($2,$3) IN (SELECT * FROM clockgrove.runtime_private_timelines()))`,
          [...ownerScope(fork), fork.copyOnly],
        );
        if (!rows.length)
          throw new AuthorizationRefusedError("historical fork requires a current owner");
      }
      return operation();
    });
  }
}

function ownerScope({ request, context }: Fork) {
  return [
    request.tenantId,
    request.worldId,
    request.parentTimelineId,
    context.spaceId,
    context.worldMembershipId,
  ];
}

function authorize(context: TrustedExecutionContext, request: ForkRequest, copyOnly = false): Fork {
  const author = context.grants.some((grant) => grant === FORK_AUTHOR_GRANT);
  if (
    context.tenantId !== request.tenantId ||
    context.worldId !== request.worldId ||
    context.timelineId !== request.parentTimelineId ||
    context.worldMembershipId === undefined
  )
    throw new AuthorizationRefusedError("forking requires a matching live membership");
  if (copyOnly) {
    if (
      !request.journalPosition ||
      request.modelCallLimit ||
      (!author && !context.grants.some((grant) => grant === "runtime:world-command"))
    )
      throw new AuthorizationRefusedError("a copy requires a point and play authority");
  } else if (!author || !context.privacyCeiling.allowedCategories.includes("private_cognition")) {
    throw new AuthorizationRefusedError(
      `forking needs a world membership with ${FORK_AUTHOR_GRANT} and a private_cognition ceiling on the live timeline`,
    );
  }
  if (
    request.journalPosition !== undefined &&
    (!context.spaceId ||
      context.roles.some((role) => role === "actor") ||
      !context.privacyCeiling.allowedCategories.includes("public_scene") ||
      (!copyOnly &&
        (!context.roles.some((role) => role === "owner") ||
          !context.grants.some((grant) => grant === "runtime:world-inspect"))))
  ) {
    throw new AuthorizationRefusedError("historical fork requires owner inspection authority");
  }
  const commandId = forkCommandId(request.forkRequestId);
  const own: RuntimeAuthorizationContext = {
    tenantId: context.tenantId,
    principalId: context.principalId,
    // Snapshot and manifest storage need the private sidecar. The decision records
    // the original caller's grants and ceiling, which also govern subsequent play.
    privacyCeiling:
      copyOnly && !context.privacyCeiling.allowedCategories.includes("private_cognition")
        ? {
            version: 1,
            allowedCategories: [...context.privacyCeiling.allowedCategories, "private_cognition"],
          }
        : context.privacyCeiling,
    callerKind: context.callerKind,
    authentication: context.authentication,
  };
  return {
    copyOnly,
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
