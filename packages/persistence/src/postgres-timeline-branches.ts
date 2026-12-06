import {
  type ArtifactStore,
  AuthorizationRefusedError,
  type BranchManifestRecord,
  BranchRefusedError,
  type BranchReplayVerification,
  type DecodeResource,
  type ForkManifest,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  type ReplayMode,
  type RuntimeAuthorizationContext,
  verifyBranchReplay,
  type WorldPartitionScope,
} from "@clockgrove/application";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";

import { PostgreSqlJournalRangeSource } from "./postgres-journal-range.js";
import { PostgreSqlSnapshotStore } from "./postgres-snapshots.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import { PostgreSqlWorldProvisioningStore } from "./postgres-world-provisioning.js";

/** Read-only physical replay of a preview branch for an authorized world inspector. */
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

    const record = await withClientTransaction(
      this.client,
      { authorization: context, begin: "BEGIN READ ONLY" },
      async (): Promise<BranchManifestRecord> => {
        const { rows } = await this.client.query(
          `SELECT manifest, manifest_hash, parent_timeline_id FROM clockgrove.fork_manifests
            WHERE tenant_id = $1 AND world_id = $2 AND branch_timeline_id = $3
              AND $4 IN (branch_timeline_id, parent_timeline_id)`,
          [scope.tenantId, scope.worldId, scope.timelineId, context.timelineId],
        );
        const row = rows[0] as
          | { manifest: ForkManifest; manifest_hash: string; parent_timeline_id: string }
          | undefined;
        if (row === undefined) throw new BranchRefusedError("timeline_missing");
        if (row.parent_timeline_id !== row.manifest.parentTimelineId)
          throw new BranchRefusedError("manifest_hash_mismatch");
        return { manifest: row.manifest, manifestHash: row.manifest_hash };
      },
    );
    // The manifest is private, but the physical replay must never copy live private cognition.
    const authorization: RuntimeAuthorizationContext = {
      ...context,
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    };
    const partition = {
      ...scope,
      ...(context.spaceId === undefined ? {} : { spaceId: context.spaceId }),
    };
    return verifyBranchReplay(authorization, partition, record, mode, {
      ...this.replayPorts,
      snapshots: new PostgreSqlSnapshotStore(this.client),
      birth: new PostgreSqlWorldProvisioningStore(this.client),
      events: new JournalRangeReader(
        new PostgreSqlJournalRangeSource(this.client, authorization),
        JOURNAL_EVENT_REGISTRY,
      ),
    });
  }
}
