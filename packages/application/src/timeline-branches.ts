import type { SpaceId, TimelineId } from "@clockgrove/contracts";
import { physicalWorldState, type WorldState } from "@clockgrove/domain";
import { canonicalSerialize } from "@clockgrove/kernel";

import {
  type PartitionReplayResult,
  type PhysicalPartitionReplayPorts,
  type ReplayMode,
  type ReplayStart,
  replayBirth,
  replayPartition,
} from "./partition-replay.js";
import {
  type PartitionStateDocument,
  scheduleQueueHash,
  worldStateHash,
  worldStateHashMatches,
} from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import {
  compatibilityBeforeVisitors,
  isSnapshotCompatible,
  loadPartitionSnapshot,
  matchesBeforeVisitors,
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
  | "branch_apply_failed"
  | "branch_apply_pending"
  | "branch_clock_running"
  | "branch_run_mode_refused"
  | "compare_too_large"
  | "branch_run_conflict"
  | "branch_run_paused"
  | "branch_run_cancelled"
  | "branch_run_complete"
  | "branch_stopped"
  | "preview_control_conflict"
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

/** The kernel partition ID is distinct from the journal route partition ID. */
type ForkStateScope = Pick<WorldState, "tenantId" | "worldId" | "timelineId" | "partitionId">;

/** Rebinds the physical scope while preserving local object, place and partition identities. */
export function readdressBranchState(
  state: WorldState,
  parent: ForkStateScope,
  branchTimelineId: TimelineId,
): WorldState {
  if (
    state.tenantId !== parent.tenantId ||
    state.worldId !== parent.worldId ||
    state.timelineId !== parent.timelineId ||
    state.partitionId !== parent.partitionId ||
    branchTimelineId === parent.timelineId
  )
    throw new BranchRefusedError("branch_base_mismatch");
  const spatialRegions = state.spatialRegions?.map((region) => {
    const ref = region.parent;
    if (ref === undefined) return region;
    if (
      (ref.worldId !== undefined && ref.worldId !== parent.worldId) ||
      (ref.timelineId !== undefined && ref.timelineId !== parent.timelineId)
    )
      throw new BranchRefusedError("branch_base_mismatch");
    return ref.timelineId === undefined
      ? region
      : { ...region, parent: { ...ref, timelineId: branchTimelineId } };
  });
  return {
    ...physicalWorldState(state),
    // Each player chooses the risks of this timeline for themselves.
    ...(state.visitors && {
      visitors: state.visitors.map(({ harmAgreement: _, ...body }) => body),
    }),
    timelineId: branchTimelineId,
    ...(spatialRegions === undefined ? {} : { spatialRegions }),
  };
}

/** Retargets inherited schedule ownership without changing the canonical queue order. */
export function readdressBranchDocument(
  document: PartitionStateDocument,
  parent: ForkStateScope,
  branchTimelineId: TimelineId,
): PartitionStateDocument {
  const state = readdressBranchState(document.state, parent, branchTimelineId);
  const schedules = document.schedules.map((item) => {
    if (
      item.tenantId !== parent.tenantId ||
      item.worldId !== parent.worldId ||
      item.timelineId !== parent.timelineId ||
      item.ownerPartitionId !== parent.partitionId
    )
      throw new BranchRefusedError("branch_base_mismatch");
    return { ...item, timelineId: branchTimelineId };
  });
  return { state, schedules, randomState: document.randomState };
}

/** Verify the entire stored manifest and its identity before following any of its references. */
export function verifyForkManifest(
  record: BranchManifestRecord,
  scope: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
) {
  const { manifest, manifestHash } = record;
  if (
    manifest.schemaVersion !== FORK_MANIFEST_SCHEMA_VERSION ||
    manifest.tenantId !== scope.tenantId ||
    manifest.worldId !== scope.worldId ||
    manifest.branchTimelineId !== scope.timelineId ||
    manifest.parentTimelineId === manifest.branchTimelineId ||
    forkManifestHash(manifest) !== manifestHash
  )
    throw new BranchRefusedError("manifest_hash_mismatch");
  return manifest;
}

export interface BranchReplayPorts extends PhysicalPartitionReplayPorts, PartitionSnapshotPorts {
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
  /** The recorded parent cut, before changing its physical address. */
  readonly base: PartitionReplayResult;
  readonly branchState: WorldState;
  readonly snapshot?: SnapshotRef;
  /** A pinned snapshot can serve as a resumable base only when it covers the entire cut. */
  readonly resumable?: PartitionStateDocument;
}

/**
 * Whether a state has a hash the manifest records. One cut before a state held its visitors (issue
 * 2170) records the hashes of a state without them, and the journal of its parent still tells of them.
 */
function manifestMatcher({ pack, policyVersions }: ForkManifest) {
  const { packContentHash: _pack, ...before } = compatibilityBeforeVisitors(pack.contentHash);
  return canonicalSerialize(policyVersions.compatibility) === canonicalSerialize(before)
    ? matchesBeforeVisitors
    : worldStateHashMatches;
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
  const matches = manifestMatcher(manifest);
  const parentStateScope = { ...parent, partitionId: head.statePartitionId };
  const to = BigInt(head.headSequence);
  const pinned = manifest.baseSnapshots.find(
    ({ partitionId }) => partitionId === scope.partitionId,
  );
  if (
    options.requireExactSnapshot === true &&
    (pinned === undefined || BigInt(pinned.coveredPartitionSequence) !== to)
  )
    throw new BranchRefusedError("branch_base_incomplete");
  let snapshot: Awaited<ReturnType<typeof loadPartitionSnapshot>> | undefined;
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
      ref.coveredPartitionSequence !== at ||
      ref.stateHash !== pinned.stateHash ||
      ref.scope.tenantId !== parent.tenantId ||
      ref.scope.worldId !== parent.worldId ||
      ref.scope.timelineId !== parent.timelineId ||
      ref.scope.partitionId !== parent.partitionId ||
      ref.scope.spaceId !== head.spaceId
    )
      throw new BranchRefusedError("branch_base_mismatch");
    const { contentHash } = manifest.pack;
    const before = compatibilityBeforeVisitors(contentHash);
    if (isSnapshotCompatible(ref.compatibility, before)) {
      // It lacks its visitors: the state comes from birth, and the snapshot's queue and draws with it.
      const { document } = await loadPartitionSnapshot(
        authorization,
        ref,
        contentHash,
        ports,
        before,
      );
      const birth = await replayBirth(authorization, parent, ports);
      const { state } = await replayPartition(parent, birth, at, ports);
      if (!matchesBeforeVisitors(state, ref.stateHash))
        throw new BranchRefusedError("branch_base_mismatch");
      snapshot = { ref, document: { ...document, state } };
    } else snapshot = await loadPartitionSnapshot(authorization, ref, contentHash, ports);
    start = {
      state: snapshot.document.state,
      coveredPartitionSequence: ref.coveredPartitionSequence,
      snapshotId: ref.snapshotId,
    };
  }
  const result = await replayPartition(parent, start, to, ports);
  if (
    !matches(result.state, head.stateHash) ||
    result.state.revision !== BigInt(head.stateRevision) ||
    result.state.simulationTime !== BigInt(head.simulationTime)
  )
    throw new BranchRefusedError("branch_base_mismatch");
  let resumable: PartitionStateDocument | undefined;
  if (snapshot !== undefined && snapshot.ref.coveredPartitionSequence === to) {
    const queue = manifest.scheduleHashes.find((entry) => entry.partitionId === scope.partitionId);
    if (
      queue === undefined ||
      scheduleQueueHash(snapshot.document.schedules) !== queue.schedulesHash
    )
      throw new BranchRefusedError("branch_base_mismatch");
    resumable = readdressBranchDocument(snapshot.document, parentStateScope, scope.timelineId);
    if (scheduleQueueHash(resumable.schedules) !== queue.branchSchedulesHash)
      throw new BranchRefusedError("branch_base_mismatch");
  }
  const branchState =
    resumable?.state ?? readdressBranchState(result.state, parentStateScope, scope.timelineId);
  if (!matches(branchState, head.branchStateHash))
    throw new BranchRefusedError("branch_base_mismatch");
  return {
    head,
    base: { ...result, state: physicalWorldState(result.state), stateHash: head.stateHash },
    branchState,
    ...(snapshot === undefined ? {} : { snapshot: snapshot.ref }),
    ...(resumable === undefined ? {} : { resumable }),
  };
}

export interface BranchReplayCheckpoint {
  readonly kind: "base_snapshot" | "manifest_head" | "branch_base" | "branch_head";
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
  const { head, base, branchState, snapshot } = await branchBaseState(
    authorization,
    scope,
    record,
    ports,
  );
  const own = await ports.snapshots.readCommitted(authorization, scope);
  const target = own?.coveredPartitionSequence ?? base.coveredPartitionSequence;
  const expectedHeadHash = own?.stored.stateHash ?? head.branchStateHash;
  if (target < base.coveredPartitionSequence) throw new BranchRefusedError("branch_base_mismatch");
  const replay = await replayPartition(
    scope,
    {
      state: branchState,
      coveredPartitionSequence: base.coveredPartitionSequence,
      ...(snapshot === undefined ? {} : { snapshotId: snapshot.snapshotId }),
    },
    target,
    ports,
  );
  // Hashes this branch took from its cut; those of its own partition are today's.
  const cutMatches = manifestMatcher(record.manifest);
  const matchesHead = (own ? worldStateHashMatches : cutMatches)(replay.state, expectedHeadHash);
  const checkpoints: BranchReplayCheckpoint[] = [];
  if (mode === "diagnostic") {
    const parent = { ...scope, timelineId: record.manifest.parentTimelineId };
    let start: ReplayStart = await replayBirth(authorization, parent, ports);
    if (snapshot !== undefined) {
      const reached = await replayPartition(
        parent,
        start,
        snapshot.coveredPartitionSequence,
        ports,
      );
      checkpoints.push(
        checkpoint("base_snapshot", snapshot.stateHash, reached, matchesBeforeVisitors),
      );
      start = reached;
    }
    const cut = await replayPartition(parent, start, base.coveredPartitionSequence, ports);
    checkpoints.push(checkpoint("manifest_head", base.stateHash, cut, cutMatches));
    const diagnosticBranch = readdressBranchState(
      cut.state,
      { ...parent, partitionId: head.statePartitionId },
      scope.timelineId,
    );
    checkpoints.push(
      checkpoint(
        "branch_base",
        head.branchStateHash,
        { ...cut, state: diagnosticBranch, stateHash: worldStateHash(diagnosticBranch) },
        cutMatches,
      ),
    );
    checkpoints.push(checkpoint("branch_head", expectedHeadHash, replay, () => matchesHead));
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
  matches: (state: WorldState, recorded: string) => boolean,
): BranchReplayCheckpoint {
  return {
    kind,
    coveredPartitionSequence: result.coveredPartitionSequence,
    expected,
    replayed: matches(result.state, expected) ? expected : result.stateHash,
  };
}
