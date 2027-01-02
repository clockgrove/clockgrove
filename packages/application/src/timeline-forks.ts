import {
  type CommandId,
  ContractDecodeError,
  decodeOpaqueId,
  type PartitionId,
  type SpaceId,
  type StreamId,
  type TenantId,
  type TimelineId,
  type WorldId,
} from "@clockgrove/contracts";
import { validateNamedRandomState } from "@clockgrove/domain";
import { canonicalBytes, restoreNamedRandomState, sha256Hex } from "@clockgrove/kernel";
import { TRUSTED_ID_PREFIX } from "./authority-decision.js";
import { type CanonicalNode, encodeCanonicalNode } from "./canonical-node.js";
import type { RuleControl } from "./rule-controls.js";
import type { TimelineClockPolicy } from "./timeline-clock.js";

/**
 * The narrowest grant for forking (recorded decision, Kirk 2026-12-01).
 * Never `runtime:world-command`.
 */
export const FORK_AUTHOR_GRANT = "runtime:world-author";

/** Decision in issue 527: bounds storage until retention lands. */
export const MAX_BRANCHES_PER_WORLD = 8;

export const FORK_MANIFEST_SCHEMA_VERSION = 1;

export interface ForkRequest {
  readonly version: 1;
  readonly forkRequestId: string;
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly parentTimelineId: TimelineId;
  readonly journalPosition?: string;
  readonly modelCallLimit?: number;
}

const FORK_REQUEST_KEYS = ["version", "forkRequestId", "tenantId", "worldId", "parentTimelineId"];
const FORK_REQUEST_ID = /^[A-Za-z0-9._:-]{1,200}$/u;

export function decodeForkRequest(value: unknown): ForkRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ContractDecodeError("forkRequest", "expected a fork request object");
  }
  const keys = Object.keys(value);
  if (
    FORK_REQUEST_KEYS.some((key) => !keys.includes(key)) ||
    keys.some(
      (key) =>
        key !== "modelCallLimit" && key !== "journalPosition" && !FORK_REQUEST_KEYS.includes(key),
    )
  ) {
    throw new ContractDecodeError("forkRequest", "expected exactly the fork request fields");
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) {
    throw new ContractDecodeError("forkRequest.version", "expected version 1");
  }
  if (typeof record.forkRequestId !== "string" || !FORK_REQUEST_ID.test(record.forkRequestId)) {
    throw new ContractDecodeError(
      "forkRequest.forkRequestId",
      "expected 1 through 200 characters of [A-Za-z0-9._:-]",
    );
  }
  const position = record.journalPosition;
  if (
    "journalPosition" in record &&
    (typeof position !== "string" ||
      !/^[1-9][0-9]{0,18}$/u.test(position) ||
      BigInt(position) > 9223372036854775807n)
  ) {
    throw new ContractDecodeError(
      "forkRequest.journalPosition",
      "expected a positive PostgreSQL bigint in decimal",
    );
  }
  const limit = record.modelCallLimit;
  if (
    "modelCallLimit" in record &&
    (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)
  ) {
    throw new ContractDecodeError(
      "forkRequest.modelCallLimit",
      "expected a nonnegative safe integer",
    );
  }
  return {
    version: 1,
    ...(typeof position === "string" ? { journalPosition: position } : {}),
    ...(typeof limit === "number" ? { modelCallLimit: limit } : {}),
    forkRequestId: record.forkRequestId,
    tenantId: decodeOpaqueId(record.tenantId, "TenantId", "forkRequest.tenantId"),
    worldId: decodeOpaqueId(record.worldId, "WorldId", "forkRequest.worldId"),
    parentTimelineId: decodeOpaqueId(
      record.parentTimelineId,
      "TimelineId",
      "forkRequest.parentTimelineId",
    ),
  };
}

export function forkCommandId(forkRequestId: string): CommandId {
  return decodeOpaqueId(`${TRUSTED_ID_PREFIX}fork:${forkRequestId}`, "CommandId");
}

/**
 * Opaque and new per request; the same request derives the same ID, so the fork request ID is
 * the idempotency key.
 */
export function branchTimelineId(request: ForkRequest): TimelineId {
  const digest = sha256Hex(
    canonicalBytes([request.tenantId, request.worldId, request.forkRequestId]),
  );
  return decodeOpaqueId(`branch:${digest.slice(0, 32)}`, "TimelineId");
}

/** The receipt's command bytes. */
export function forkRequestBytes(request: ForkRequest): Uint8Array {
  return canonicalBytes(request);
}

/** Integers are decimal strings and lists are sorted by key, so the document is deterministic. */
export interface ForkRuleBaseline {
  readonly controls: readonly RuleControl[];
  readonly incomplete: readonly string[];
  /** Only settled evaluator state can cross timelines. Pending work and held command IDs stay with their owner. */
  readonly carry: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface ForkManifest {
  readonly schemaVersion: 1;
  readonly modelCallLimit?: number;
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly parentTimelineId: TimelineId;
  readonly branchTimelineId: TimelineId;
  readonly forkRequestId: string;
  /** Largest partition simulation time at the cut. */
  readonly forkSimulationTime: string;
  readonly physicalMembershipHash: string;
  readonly ruleBaseline?: ForkRuleBaseline;
  readonly partitionHeads: readonly ForkPartitionHead[];
  readonly cognitiveHeads: readonly ForkCognitiveHead[];
  readonly beliefRevisions: readonly ForkBeliefRevisions[];
  readonly documentHeads: readonly Readonly<{ documentId: string; version: number }>[];
  readonly policyAdoptions: readonly Readonly<{ bindingId: string; retired: boolean }>[];
  readonly perceptionCursors: readonly ForkPerceptionCursor[];
  readonly randomState: readonly ForkRandomState[];
  readonly scheduleHashes: readonly ForkScheduleHash[];
  readonly pack: Readonly<{ packId: string; packVersion: string; contentHash: string }>;
  readonly policyVersions: Readonly<{
    compatibility: Readonly<Record<string, unknown>>;
    clockPolicies: readonly Readonly<{
      partitionId: PartitionId;
      version: string;
      policy: CanonicalNode;
    }>[];
  }>;
  readonly baseSnapshots: readonly ForkBaseSnapshot[];
}

export interface ForkPartitionHead {
  readonly partitionId: PartitionId;
  /** Kernel ownership within the document, distinct from the routed journal partition. */
  readonly statePartitionId: PartitionId;
  readonly spaceId: SpaceId;
  readonly headSequence: string;
  readonly routingEpoch: string;
  readonly stateRevision: string;
  readonly simulationTime: string;
  readonly stateHash: string;
  readonly branchStateHash: string;
}

export interface ForkCognitiveHead {
  readonly actorId: string;
  readonly actorSequence: string;
  readonly eventId: string;
  readonly commandId: string;
}

export interface ForkBeliefRevisions {
  readonly actorId: string;
  readonly beliefs: readonly Readonly<{ beliefId: string; revision: string }>[];
}

export interface ForkPerceptionCursor {
  readonly partitionId: PartitionId;
  readonly coveredSequence: string | null;
}

export interface ForkRandomStream {
  readonly name: string;
  readonly algorithm: string;
  readonly algorithmVersion: string;
  readonly state: readonly string[];
  readonly draws: string;
}

export interface ForkRandomState {
  readonly partitionId: PartitionId;
  readonly streams: readonly ForkRandomStream[];
}

export interface ForkScheduleHash {
  readonly partitionId: PartitionId;
  readonly schedulesHash: string;
  readonly branchSchedulesHash: string;
  /** Only a cut with an older snapshot needs its own immutable queue for hydration. */
  readonly readSeed?: Readonly<{
    streamId: StreamId;
    randomState: string;
    schedules: CanonicalNode;
  }>;
  /** Preserves the command attribution of the pending items copied at first write. */
  readonly origins: readonly ForkScheduleOrigin[];
}

export interface ForkScheduleOrigin {
  readonly scheduleId: string;
  readonly idempotencyKey: string;
  readonly commandId: string;
}

export interface ForkBaseSnapshot {
  readonly partitionId: PartitionId;
  readonly snapshotId: string;
  readonly artifactId: string;
  readonly coveredPartitionSequence: string;
  readonly stateHash: string;
}

/** Unsorted pieces of the cut, as read from storage; integers are bigints. */
export interface ForkManifestInput {
  readonly documentHeads: ForkManifest["documentHeads"];
  readonly policyAdoptions: ForkManifest["policyAdoptions"];
  readonly ruleBaseline: ForkRuleBaseline;
  readonly request: ForkRequest;
  readonly branchTimelineId: TimelineId;
  readonly physicalMembershipHash: string;
  readonly partitionHeads: readonly Readonly<{
    partitionId: PartitionId;
    statePartitionId: PartitionId;
    spaceId: SpaceId;
    headSequence: bigint;
    routingEpoch: bigint;
    stateRevision: bigint;
    simulationTime: bigint;
    stateHash: string;
    branchStateHash: string;
  }>[];
  readonly cognitiveHeads: readonly Readonly<{
    actorId: string;
    actorSequence: bigint;
    eventId: string;
    commandId: string;
  }>[];
  readonly beliefRevisions: readonly Readonly<{
    actorId: string;
    beliefs: readonly Readonly<{ beliefId: string; revision: bigint }>[];
  }>[];
  readonly perceptionCursors: readonly Readonly<{
    partitionId: PartitionId;
    coveredSequence: bigint | null;
  }>[];
  /** Each partition's serialized named random state, as its state document stores it. */
  readonly randomState: readonly Readonly<{ partitionId: PartitionId; serialized: string }>[];
  readonly scheduleHashes: readonly ForkScheduleHash[];
  readonly pack: Readonly<{ packId: string; packVersion: string; contentHash: string }>;
  /** Stored snapshot compatibility; its `packContentHash` is dropped since `pack` carries it. */
  readonly compatibility: Readonly<Record<string, unknown>>;
  readonly clockPolicies: readonly Readonly<{
    partitionId: PartitionId;
    policy: TimelineClockPolicy;
  }>[];
  readonly baseSnapshots: readonly Readonly<{
    partitionId: PartitionId;
    snapshotId: string;
    artifactId: string;
    coveredPartitionSequence: bigint;
    stateHash: string;
  }>[];
}

function sortedBy<T>(items: readonly T[], key: (item: T) => string, label: string): T[] {
  const sorted = [...items].sort((a, b) => {
    const left = key(a);
    const right = key(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (let index = 1; index < sorted.length; index += 1) {
    if (key(sorted[index - 1] as T) === key(sorted[index] as T)) {
      throw new TypeError(`fork manifest ${label} has duplicate key ${key(sorted[index] as T)}`);
    }
  }
  return sorted;
}

export function buildForkManifest(input: ForkManifestInput): ForkManifest {
  if (input.partitionHeads.length === 0) {
    throw new TypeError("fork manifest needs at least one partition head");
  }
  let forkSimulationTime = input.partitionHeads[0]?.simulationTime ?? 0n;
  for (const head of input.partitionHeads) {
    if (head.simulationTime > forkSimulationTime) forkSimulationTime = head.simulationTime;
  }
  const { packContentHash: _packContentHash, ...compatibility } = input.compatibility;
  return {
    schemaVersion: FORK_MANIFEST_SCHEMA_VERSION,
    ...(input.request.modelCallLimit === undefined
      ? {}
      : { modelCallLimit: input.request.modelCallLimit }),
    tenantId: input.request.tenantId,
    worldId: input.request.worldId,
    parentTimelineId: input.request.parentTimelineId,
    branchTimelineId: input.branchTimelineId,
    forkRequestId: input.request.forkRequestId,
    forkSimulationTime: forkSimulationTime.toString(),
    physicalMembershipHash: input.physicalMembershipHash,
    ruleBaseline: input.ruleBaseline,
    partitionHeads: sortedBy(input.partitionHeads, (h) => h.partitionId, "partitionHeads").map(
      (head) => ({
        partitionId: head.partitionId,
        statePartitionId: head.statePartitionId,
        spaceId: head.spaceId,
        headSequence: head.headSequence.toString(),
        routingEpoch: head.routingEpoch.toString(),
        stateRevision: head.stateRevision.toString(),
        simulationTime: head.simulationTime.toString(),
        stateHash: head.stateHash,
        branchStateHash: head.branchStateHash,
      }),
    ),
    cognitiveHeads: sortedBy(input.cognitiveHeads, (h) => h.actorId, "cognitiveHeads").map(
      (head) => ({
        actorId: head.actorId,
        actorSequence: head.actorSequence.toString(),
        eventId: head.eventId,
        commandId: head.commandId,
      }),
    ),
    documentHeads: sortedBy(input.documentHeads, (head) => head.documentId, "documentHeads"),
    policyAdoptions: sortedBy(
      input.policyAdoptions,
      (binding) => binding.bindingId,
      "policyAdoptions",
    ),
    beliefRevisions: sortedBy(input.beliefRevisions, (r) => r.actorId, "beliefRevisions").map(
      (actor) => ({
        actorId: actor.actorId,
        beliefs: sortedBy(actor.beliefs, (b) => b.beliefId, "beliefs").map((belief) => ({
          beliefId: belief.beliefId,
          revision: belief.revision.toString(),
        })),
      }),
    ),
    perceptionCursors: sortedBy(
      input.perceptionCursors,
      (c) => c.partitionId,
      "perceptionCursors",
    ).map((cursor) => ({
      partitionId: cursor.partitionId,
      coveredSequence: cursor.coveredSequence === null ? null : cursor.coveredSequence.toString(),
    })),
    randomState: sortedBy(input.randomState, (r) => r.partitionId, "randomState").map(
      (partition) => {
        const state = restoreNamedRandomState(partition.serialized);
        validateNamedRandomState(state);
        return {
          partitionId: partition.partitionId,
          streams: sortedBy(Object.values(state), (s) => s.name, "streams").map((stream) => ({
            name: stream.name,
            algorithm: stream.algorithm.algorithm,
            algorithmVersion: stream.algorithm.version.toString(),
            state: stream.state.map((word) => word.toString()),
            draws: stream.draws.toString(),
          })),
        };
      },
    ),
    scheduleHashes: sortedBy(input.scheduleHashes, (s) => s.partitionId, "scheduleHashes").map(
      (schedule) => ({
        partitionId: schedule.partitionId,
        schedulesHash: schedule.schedulesHash,
        branchSchedulesHash: schedule.branchSchedulesHash,
        ...(schedule.readSeed ? { readSeed: schedule.readSeed } : {}),
        origins: sortedBy(schedule.origins, (origin) => origin.scheduleId, "schedule origins").map(
          ({ scheduleId, idempotencyKey, commandId }) => ({
            scheduleId,
            idempotencyKey,
            commandId,
          }),
        ),
      }),
    ),
    pack: {
      packId: input.pack.packId,
      packVersion: input.pack.packVersion,
      contentHash: input.pack.contentHash,
    },
    policyVersions: {
      compatibility,
      clockPolicies: sortedBy(input.clockPolicies, (p) => p.partitionId, "clockPolicies").map(
        ({ partitionId, policy }) => ({
          partitionId,
          version: policy.version.toString(),
          policy: encodeCanonicalNode(policy),
        }),
      ),
    },
    baseSnapshots: sortedBy(input.baseSnapshots, (s) => s.partitionId, "baseSnapshots").map(
      (snapshot) => ({
        partitionId: snapshot.partitionId,
        snapshotId: snapshot.snapshotId,
        artifactId: snapshot.artifactId,
        coveredPartitionSequence: snapshot.coveredPartitionSequence.toString(),
        stateHash: snapshot.stateHash,
      }),
    ),
  };
}

/** 64 lowercase hex digits over the manifest's canonical bytes. */
export function forkManifestHash(manifest: ForkManifest): string {
  return sha256Hex(canonicalBytes(manifest));
}

export type ForkRefusalCode =
  | "fork_player_joined"
  | "fork_player_brought"
  | "fork_membership_changed"
  | "fork_barrier_timeout"
  | "branch_limit"
  | "fork_point_unavailable"
  | "fork_not_live"
  | "fork_request_conflict";

const FORK_REFUSAL_CODES: readonly string[] = [
  "fork_player_joined",
  "fork_player_brought",
  "fork_membership_changed",
  "fork_barrier_timeout",
  "branch_limit",
  "fork_point_unavailable",
  "fork_not_live",
  "fork_request_conflict",
];

export function isForkRefusalCode(value: unknown): value is ForkRefusalCode {
  return typeof value === "string" && FORK_REFUSAL_CODES.includes(value);
}

export class ForkRefusedError extends Error {
  constructor(readonly code: ForkRefusalCode) {
    super(`fork refused: ${code}`);
    this.name = "ForkRefusedError";
  }
}

export interface ForkResult {
  readonly branchTimelineId: TimelineId;
  readonly manifest: ForkManifest;
  readonly manifestHash: string;
  readonly barrierPauseMs: number;
}
