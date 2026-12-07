import type { SpaceId } from "@clockgrove/contracts";

import {
  type PartitionReplayPorts,
  type PartitionReplayResult,
  type ReplayMode,
  type ReplayStart,
  replayBirth,
  replayPartition,
  replayReached,
} from "./partition-replay.js";
import type { PartitionStateDocument } from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import {
  loadPartitionSnapshot,
  type PartitionSnapshotPorts,
  type PartitionSnapshotStore,
  type SnapshotRef,
} from "./snapshots.js";
import {
  FORK_MANIFEST_SCHEMA_VERSION,
  type ForkManifest,
  type ForkPartitionHead,
  forkManifestHash,
} from "./timeline-forks.js";
import type { WorldPartitionScope } from "./world-command.js";

export type BranchRefusalCode =
  | "timeline_missing"
  | "timeline_other_world"
  | "branch_partition_missing"
  | "branch_archived"
  | "branch_event_limit"
  | "branch_base_incomplete"
  | "manifest_hash_mismatch"
  | "branch_base_mismatch";

export class BranchRefusedError extends Error {
  constructor(readonly code: BranchRefusalCode) {
    super(`branch refused: ${code}`);
    this.name = "BranchRefusedError";
  }
}

export interface BranchManifestRecord {
  readonly manifest: ForkManifest;
  readonly manifestHash: string;
}

export interface BranchPartitionScope extends WorldPartitionScope {
  readonly spaceId?: SpaceId;
}

/** Verify the entire stored manifest and its identity before following any of its references. */
export function verifyForkManifest(record: BranchManifestRecord, scope: WorldPartitionScope) {
  const { manifest, manifestHash } = record;
  if (
    manifest.schemaVersion !== FORK_MANIFEST_SCHEMA_VERSION ||
    manifest.tenantId !== scope.tenantId ||
    manifest.worldId !== scope.worldId ||
    manifest.branchTimelineId !== scope.timelineId ||
    forkManifestHash(manifest) !== manifestHash
  )
    throw new BranchRefusedError("manifest_hash_mismatch");
  return manifest;
}

export interface BranchReplayPorts extends PartitionReplayPorts, PartitionSnapshotPorts {
  readonly snapshots: PartitionSnapshotStore & {
    listRecent(
      authorization: RuntimeAuthorizationContext,
      scope: WorldPartitionScope,
      through: bigint,
      since: bigint,
      limit: number,
    ): Promise<readonly SnapshotRef[]>;
  };
}

export interface BranchBaseState {
  readonly head: ForkPartitionHead;
  readonly base: PartitionReplayResult;
  /** A pinned snapshot can serve as a resumable base only when it covers the entire cut. */
  readonly snapshot?: { readonly ref: SnapshotRef; readonly document: PartitionStateDocument };
}

/** Read the branch's physical starting state without creating a branch partition. */
export async function branchBaseState(
  authorization: RuntimeAuthorizationContext,
  scope: BranchPartitionScope,
  record: BranchManifestRecord,
  ports: BranchReplayPorts,
  options: { readonly requireExactSnapshot?: true } = {},
): Promise<BranchBaseState> {
  const manifest = verifyForkManifest(record, scope);
  const parent = { ...scope, timelineId: manifest.parentTimelineId };
  const head = manifest.partitionHeads.find(({ partitionId }) => partitionId === scope.partitionId);
  if (head === undefined || (scope.spaceId !== undefined && head.spaceId !== scope.spaceId))
    throw new BranchRefusedError("branch_partition_missing");
  const to = BigInt(head.headSequence);
  const pinned = manifest.baseSnapshots.find(
    ({ partitionId }) => partitionId === scope.partitionId,
  );
  if (
    options.requireExactSnapshot === true &&
    (pinned === undefined || BigInt(pinned.coveredPartitionSequence) !== to)
  )
    throw new BranchRefusedError("branch_base_incomplete");
  let snapshot: BranchBaseState["snapshot"];
  let start: ReplayStart;
  if (pinned === undefined) {
    start = await replayBirth(authorization, parent, ports);
  } else {
    const at = BigInt(pinned.coveredPartitionSequence);
    if (at > to) throw new BranchRefusedError("branch_base_mismatch");
    const [ref] = await ports.snapshots.listRecent(authorization, parent, at, at, 1);
    if (
      ref === undefined ||
      ref.snapshotId !== pinned.snapshotId ||
      ref.artifactId !== pinned.artifactId ||
      ref.stateHash !== pinned.stateHash ||
      ref.scope.spaceId !== head.spaceId
    )
      throw new BranchRefusedError("branch_base_mismatch");
    snapshot = await loadPartitionSnapshot(authorization, ref, manifest.pack.contentHash, ports);
    start = {
      state: snapshot.document.state,
      coveredPartitionSequence: ref.coveredPartitionSequence,
      snapshotId: ref.snapshotId,
    };
  }
  const result = await replayPartition(parent, start, to, ports);
  if (!replayReached(result, head.stateHash)) throw new BranchRefusedError("branch_base_mismatch");
  const base = { ...result, stateHash: head.stateHash };
  return { head, base, ...(snapshot === undefined ? {} : { snapshot }) };
}

export interface BranchReplayCheckpoint {
  readonly kind: "base_snapshot" | "manifest_head" | "branch_head";
  readonly coveredPartitionSequence: bigint;
  readonly expected: string;
  readonly replayed: string;
}

export interface BranchReplayVerification {
  readonly verified: boolean;
  readonly expectedHeadHash: string;
  readonly replay: PartitionReplayResult;
  readonly checkpoints: readonly BranchReplayCheckpoint[];
}

/** Replay the pinned parent prefix and only the branch's own suffix. */
export async function verifyBranchReplay(
  authorization: RuntimeAuthorizationContext,
  scope: BranchPartitionScope,
  record: BranchManifestRecord,
  mode: ReplayMode,
  ports: BranchReplayPorts,
): Promise<BranchReplayVerification> {
  const { base, snapshot } = await branchBaseState(authorization, scope, record, ports);
  const own = await ports.snapshots.readCommitted(authorization, scope);
  const target = own?.coveredPartitionSequence ?? base.coveredPartitionSequence;
  const expectedHeadHash = own?.stored.stateHash ?? base.stateHash;
  if (target < base.coveredPartitionSequence) throw new BranchRefusedError("branch_base_mismatch");
  const replay = await replayPartition(
    scope,
    { ...base, ...(snapshot === undefined ? {} : { snapshotId: snapshot.ref.snapshotId }) },
    target,
    ports,
  );
  const matchesHead = replayReached(replay, expectedHeadHash);
  const checkpoints: BranchReplayCheckpoint[] = [];
  if (mode === "diagnostic") {
    const parent = { ...scope, timelineId: record.manifest.parentTimelineId };
    let start: ReplayStart = await replayBirth(authorization, parent, ports);
    if (snapshot !== undefined) {
      const reached = await replayPartition(
        parent,
        start,
        snapshot.ref.coveredPartitionSequence,
        ports,
      );
      checkpoints.push(checkpoint("base_snapshot", snapshot.ref.stateHash, reached));
      start = reached;
    }
    const cut = await replayPartition(parent, start, base.coveredPartitionSequence, ports);
    checkpoints.push(checkpoint("manifest_head", base.stateHash, cut));
    checkpoints.push(checkpoint("branch_head", expectedHeadHash, replay));
  }
  return {
    verified: matchesHead && checkpoints.every(({ expected, replayed }) => expected === replayed),
    expectedHeadHash,
    replay: matchesHead ? { ...replay, stateHash: expectedHeadHash } : replay,
    checkpoints,
  };
}

function checkpoint(
  kind: BranchReplayCheckpoint["kind"],
  expected: string,
  result: PartitionReplayResult,
): BranchReplayCheckpoint {
  return {
    kind,
    coveredPartitionSequence: result.coveredPartitionSequence,
    expected,
    replayed: replayReached(result, expected) ? expected : result.stateHash,
  };
}
