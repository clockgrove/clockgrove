import {
  type ArtifactStore,
  AuthorizationRefusedError,
  type BranchManifestRecord,
  BranchRefusedError,
  type BranchReplayPorts,
  type BranchReplayVerification,
  branchBaseState,
  type DecodeResource,
  type EncodedPartitionState,
  encodePartitionState,
  type ForkManifest,
  type ForkPartitionHead,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  type ReplayMode,
  type RuntimeAuthorizationContext,
  type SnapshotRef,
  scheduleQueueHash,
  verifyBranchReplay,
  type WorldPartitionScope,
} from "@clockgrove/application";
import { decodeOpaqueId, type TimelineId } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";

import { PostgreSqlJournalRangeSource } from "./postgres-journal-range.js";
import { insertInitialSchedules } from "./postgres-schedules.js";
import { PostgreSqlSnapshotStore } from "./postgres-snapshots.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import type { WorldOwnerRoute } from "./postgres-world-owner.js";
import { PostgreSqlWorldProvisioningStore } from "./postgres-world-provisioning.js";

/** Physical replay and lazy partition storage for an authorized preview branch. */
export class PostgreSqlBranchTimelines {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly replayPorts: {
      readonly artifacts: ArtifactStore;
      readonly decodeResource: DecodeResource;
    },
  ) {}

  async verifyReplay(
    context: TrustedExecutionContext,
    scope: WorldPartitionScope,
    mode: ReplayMode,
  ): Promise<BranchReplayVerification> {
    if (
      context.tenantId !== scope.tenantId ||
      context.worldId !== scope.worldId ||
      context.timelineId === undefined ||
      context.worldMembershipId === undefined ||
      !context.grants.some((grant) => grant === "runtime:world-inspect") ||
      !context.privacyCeiling.allowedCategories.includes("public_scene") ||
      !context.privacyCeiling.allowedCategories.includes("private_cognition")
    )
      throw new AuthorizationRefusedError(
        "branch replay needs world inspection authority and public_scene and private_cognition ceilings",
      );

    const record = await this.readManifest(context, scope, context.timelineId);
    const authorization = publicAuthorization(context);
    const partition = {
      ...scope,
      ...(context.spaceId === undefined ? {} : { spaceId: context.spaceId }),
    };
    return verifyBranchReplay(authorization, partition, record, mode, this.ports(authorization));
  }

  /**
   * Copies only the addressed partition on its first authorized write. The caller is already
   * authenticated against the live space. A fork manifest is private, so only the internal lookup
   * uses this world's system principal; the write is attributed to the caller.
   */
  async materialize(
    context: TrustedExecutionContext,
    scope: WorldPartitionScope,
  ): Promise<WorldOwnerRoute> {
    if (
      context.tenantId !== scope.tenantId ||
      context.worldId !== scope.worldId ||
      context.timelineId === undefined ||
      context.timelineId === scope.timelineId ||
      context.spaceId === undefined ||
      context.worldMembershipId === undefined ||
      !context.grants.some((grant) => grant === "runtime:world-command") ||
      !context.privacyCeiling.allowedCategories.includes("public_scene")
    )
      throw new AuthorizationRefusedError(
        "branch materialization needs live world command authority",
      );

    const parentTimelineId = context.timelineId;
    const record = await this.readManifest(
      {
        tenantId: scope.tenantId,
        principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
        privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] },
      },
      scope,
      parentTimelineId,
      true,
    );
    const authorization = publicAuthorization(context);
    const partition = { ...scope, spaceId: context.spaceId };
    const { head, snapshot } = await branchBaseState(
      authorization,
      partition,
      record,
      this.ports(authorization),
      { requireExactSnapshot: true },
    );
    if (snapshot === undefined) throw new BranchRefusedError("branch_base_incomplete");
    const stored = encodePartitionState(snapshot.document);
    const queue = record.manifest.scheduleHashes.find(
      (entry) => entry.partitionId === scope.partitionId,
    );
    if (
      queue === undefined ||
      queue.schedulesHash !== scheduleQueueHash(snapshot.document.schedules) ||
      stored.stateHash !== head.stateHash ||
      stored.revision !== BigInt(head.stateRevision) ||
      stored.simulationTime !== BigInt(head.simulationTime)
    )
      throw new BranchRefusedError("branch_base_mismatch");
    const bySchedule = new Map(queue.origins.map((origin) => [origin.scheduleId, origin]));
    if (bySchedule.size !== queue.origins.length || bySchedule.size !== stored.schedules.length)
      throw new BranchRefusedError("branch_base_mismatch");
    const schedules = stored.schedules.map((schedule) => {
      const origin = bySchedule.get(schedule.scheduleId);
      if (origin === undefined || origin.idempotencyKey !== schedule.idempotencyKey)
        throw new BranchRefusedError("branch_base_mismatch");
      return { ...schedule, scheduledByCommandId: decodeOpaqueId(origin.commandId, "CommandId") };
    });

    return withClientTransaction(this.client, { authorization }, async () => {
      const existing = await this.lockBranchRoute(scope, parentTimelineId, head.spaceId);
      if (existing !== undefined) return existing;
      return this.insertPartition(scope, head, snapshot.ref, stored, schedules);
    });
  }

  private readManifest(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    callerTimeline: TimelineId,
    requireActive = false,
  ): Promise<BranchManifestRecord> {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const { rows } = await this.client.query(
          `SELECT cut.manifest, cut.manifest_hash, branch.parent_timeline_id, branch.state
             FROM clockgrove.timelines AS branch
             LEFT JOIN clockgrove.fork_manifests AS cut ON
               cut.tenant_id = branch.tenant_id AND cut.world_id = branch.world_id
                 AND cut.branch_timeline_id = branch.timeline_id
            WHERE branch.tenant_id = $1 AND branch.world_id = $2
              AND branch.timeline_id = $3 AND branch.kind = 'branch'
              AND $4 IN (branch.timeline_id, branch.parent_timeline_id)`,
          [scope.tenantId, scope.worldId, scope.timelineId, callerTimeline],
        );
        const row = rows[0] as
          | {
              manifest: ForkManifest | null;
              manifest_hash: string | null;
              parent_timeline_id: string;
              state: string;
            }
          | undefined;
        if (row === undefined) throw new BranchRefusedError("timeline_missing");
        if (requireActive && row.state !== "active")
          throw new BranchRefusedError("branch_archived");
        if (row.manifest === null || row.manifest_hash === null)
          throw new BranchRefusedError("timeline_missing");
        if (row.parent_timeline_id !== row.manifest.parentTimelineId)
          throw new BranchRefusedError("manifest_hash_mismatch");
        return { manifest: row.manifest, manifestHash: row.manifest_hash };
      },
    );
  }

  /** Archive and every first write share this branch-row fence. Called in the write transaction. */
  private async lockBranchRoute(
    scope: WorldPartitionScope,
    parentTimelineId: TimelineId,
    spaceId: WorldOwnerRoute["spaceId"],
  ): Promise<WorldOwnerRoute | undefined> {
    const { rows: branches } = await this.client.query(
      `SELECT branch.state FROM clockgrove.timelines AS branch
        WHERE branch.tenant_id = $1 AND branch.world_id = $2 AND branch.timeline_id = $3
          AND branch.kind = 'branch' AND branch.parent_timeline_id = $4
        FOR NO KEY UPDATE`,
      [scope.tenantId, scope.worldId, scope.timelineId, parentTimelineId],
    );
    const branch = branches[0] as { state: string } | undefined;
    if (branch === undefined) throw new BranchRefusedError("timeline_missing");
    if (branch.state !== "active") throw new BranchRefusedError("branch_archived");
    // A fresh statement sees the partition installed by a concurrent holder of the branch lock.
    const { rows } = await this.client.query(
      `SELECT head.space_id, head.routing_epoch::text, stream.stream_id,
              state.partition_id AS state_partition
         FROM clockgrove.timeline_partitions AS head
         LEFT JOIN clockgrove.streams AS stream
           USING (tenant_id, world_id, timeline_id, partition_id, space_id)
         LEFT JOIN clockgrove.partition_states AS state
           USING (tenant_id, world_id, timeline_id, partition_id, space_id)
        WHERE head.tenant_id = $1 AND head.world_id = $2 AND head.timeline_id = $3
          AND head.partition_id = $4`,
      [scope.tenantId, scope.worldId, scope.timelineId, scope.partitionId],
    );
    const row = rows[0] as
      | {
          space_id: string;
          routing_epoch: string;
          stream_id: string | null;
          state_partition: string | null;
        }
      | undefined;
    if (row === undefined) return undefined;
    if (row.space_id !== spaceId) throw new BranchRefusedError("branch_partition_missing");
    if (rows.length !== 1 || row.stream_id === null || row.state_partition !== scope.partitionId)
      throw new BranchRefusedError("branch_base_mismatch");
    return {
      partitionId: scope.partitionId,
      spaceId,
      streamId: decodeOpaqueId(row.stream_id, "StreamId"),
      routingEpoch: BigInt(row.routing_epoch),
    };
  }

  private async insertPartition(
    scope: WorldPartitionScope,
    head: ForkPartitionHead,
    snapshot: SnapshotRef,
    stored: EncodedPartitionState,
    schedules: Parameters<typeof insertInitialSchedules>[2],
  ): Promise<WorldOwnerRoute> {
    const key = [scope.tenantId, scope.worldId, scope.timelineId, head.partitionId, head.spaceId];
    await this.client.query(
      `INSERT INTO clockgrove.timeline_partitions (
         tenant_id, world_id, timeline_id, partition_id, space_id, routing_epoch, head_sequence
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [...key, head.routingEpoch, head.headSequence],
    );
    await this.client.query(
      `INSERT INTO clockgrove.streams (
         tenant_id, world_id, timeline_id, partition_id, space_id, stream_id, current_sequence
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [...key, snapshot.streamId, snapshot.coveredStreamSequence.toString()],
    );
    await this.client.query(
      `INSERT INTO clockgrove.partition_states (
         tenant_id, world_id, timeline_id, partition_id, space_id, revision, covered_head_sequence,
         simulation_time, document_version, document, document_hash, state_hash
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)`,
      [
        ...key,
        stored.revision.toString(),
        head.headSequence,
        stored.simulationTime.toString(),
        stored.documentVersion,
        JSON.stringify(stored.document),
        stored.documentHash,
        stored.stateHash,
      ],
    );
    await insertInitialSchedules(this.client, { ...scope, spaceId: head.spaceId }, schedules);
    return {
      partitionId: head.partitionId,
      spaceId: head.spaceId,
      streamId: snapshot.streamId,
      routingEpoch: BigInt(head.routingEpoch),
    };
  }

  private ports(authorization: RuntimeAuthorizationContext): BranchReplayPorts {
    return {
      ...this.replayPorts,
      snapshots: new PostgreSqlSnapshotStore(this.client),
      birth: new PostgreSqlWorldProvisioningStore(this.client),
      events: new JournalRangeReader(
        new PostgreSqlJournalRangeSource(this.client, authorization),
        JOURNAL_EVENT_REGISTRY,
      ),
    };
  }
}

/** The manifest is private, while these state reads and writes are physical only. */
function publicAuthorization(context: TrustedExecutionContext): RuntimeAuthorizationContext {
  return { ...context, privacyCeiling: { version: 1, allowedCategories: ["public_scene"] } };
}
