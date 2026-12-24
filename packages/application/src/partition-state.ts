import type { ScriptedCognitionState, WorldState } from "@clockgrove/domain";
import { physicalWorldState } from "@clockgrove/domain";
import type { ScheduledItem, ScheduleQueue, WorldScheduledPayload } from "@clockgrove/kernel";
import {
  canonicalBytes,
  createScheduleQueue,
  sha256Hex,
  worldStateFingerprint,
} from "@clockgrove/kernel";

import type { CanonicalNode } from "./canonical-node.js";
import { CanonicalNodeError, decodeCanonicalNode, encodeCanonicalNode } from "./canonical-node.js";

/**
 * Version 2 keeps the world state, the named random state and the hash of the schedule queue in the
 * document; the queue itself is stored as one row per scheduled occurrence (Wave 2 plan §7.3).
 */
export const PARTITION_STATE_DOCUMENT_VERSION = 2;
const DOCUMENT_KIND = "clockgrove.partition-state";

/**
 * The live state of one partition: everything the Wave 1 kernel reads and returns. `randomState` is
 * the kernel's serialized named random state. `state.scriptedCognition`, when present, is the
 * partition's private cognition record joined in: the stored document never holds it.
 */
export interface PartitionStateDocument {
  readonly state: WorldState;
  readonly schedules: ScheduleQueue<WorldScheduledPayload>;
  readonly randomState: string;
}

/** One scheduled occurrence as stored: its indexed fields and the typed canonical node of the item. */
export interface EncodedScheduleItem {
  readonly scheduleId: string;
  readonly idempotencyKey: string;
  readonly ownerPartitionId: string;
  readonly dueAt: bigint;
  readonly priority: number;
  readonly tieBreakKey: string;
  readonly kind: string;
  readonly payloadVersion: number;
  readonly catchUpClass: string;
  readonly supersedes?: string;
  readonly item: CanonicalNode;
  /** Lowercase hex SHA-256 of the canonical bytes of the item. */
  readonly itemHash: string;
}

/** A state document as stored: its canonical node, its schedule rows and the hashes that verify them. */
export interface EncodedPartitionState {
  /** The kernel revision; the partition revision clients see. */
  readonly revision: bigint;
  readonly simulationTime: bigint;
  readonly documentVersion: number;
  readonly document: CanonicalNode;
  /** Lowercase hex SHA-256 of the canonical bytes of the whole document. */
  readonly documentHash: string;
  /** Lowercase hex SHA-256 of the canonical bytes of `state`, as the simulator reports it. */
  readonly stateHash: string;
  /** The pending schedule rows, in the kernel's queue order. */
  readonly schedules: readonly EncodedScheduleItem[];
}

export type PartitionStateIntegrityReason =
  | "malformed-document"
  | "document-hash-mismatch"
  | "state-hash-mismatch"
  | "revision-mismatch"
  | "schedule-mismatch"
  | "cognition-mismatch";

/** A stored partition state does not verify. It is a defect to report, never state to run on. */
export class PartitionStateIntegrityError extends Error {
  constructor(readonly reason: PartitionStateIntegrityReason) {
    super(`partition state failed verification: ${reason}`);
    this.name = "PartitionStateIntegrityError";
  }
}

/**
 * The state hash the simulator reports for a world state: the kernel's fingerprint of the rows of its
 * physical part only, without private cognition, so a replay that cannot read private cognition
 * reaches the live hash. A live world keeps the same value running (`LiveWorld.stateHash`).
 */
export function worldStateHash(state: WorldState): string {
  return worldStateFingerprint(state);
}

/**
 * The hash a state recorded before issue 1964 carries: SHA-256 of the canonical bytes of its physical
 * part. A partition state written then keeps it until its next command; no migration rewrites one.
 */
export function previousWorldStateHash(state: WorldState): string {
  return sha256Hex(canonicalBytes(physicalWorldState(state)));
}

/**
 * The hash a state recorded before issue 483 carries: of the whole state, private cognition included.
 * A partition state written then keeps it until its next command (migration 0089 rewrites no row).
 */
export function legacyWorldStateHash(state: WorldState): string {
  return sha256Hex(canonicalBytes(state));
}

/**
 * Whether `state` has the recorded hash: its state hash; for a hash recorded before issue 1964, the
 * SHA-256 of its physical part; for one recorded before issue 483, the hash of the whole state when it
 * holds the cognition that hash covered.
 */
export function worldStateHashMatches(state: WorldState, recorded: string): boolean {
  return (
    worldStateHash(state) === recorded ||
    previousWorldStateHash(state) === recorded ||
    (state.scriptedCognition !== undefined && legacyWorldStateHash(state) === recorded)
  );
}

export const PARTITION_COGNITION_DOCUMENT_VERSION = 1;
const COGNITION_KIND = "clockgrove.partition-cognition";

/**
 * A partition's private cognition record as stored (class `private_cognition`, apart from the
 * `public_scene` state document): the typed canonical node of the actors' scripted beliefs and
 * memories, and its hash.
 */
export interface EncodedPartitionCognition {
  readonly documentVersion: number;
  readonly document: CanonicalNode;
  /** Lowercase hex SHA-256 of the canonical bytes of the record. */
  readonly cognitionHash: string;
}

/** The private cognition record of a state, or `undefined` when it holds none. */
export function encodePartitionCognition(state: WorldState): EncodedPartitionCognition | undefined {
  if (state.scriptedCognition === undefined) return undefined;
  const value = {
    kind: COGNITION_KIND,
    version: PARTITION_COGNITION_DOCUMENT_VERSION,
    scriptedCognition: state.scriptedCognition,
  };
  return {
    documentVersion: PARTITION_COGNITION_DOCUMENT_VERSION,
    document: encodeCanonicalNode(value),
    cognitionHash: sha256Hex(canonicalBytes(value)),
  };
}

/** A stored cognition record, verified against its hash; any difference is `cognition-mismatch`. */
function decodePartitionCognition(stored: EncodedPartitionCognition): ScriptedCognitionState {
  if (stored.documentVersion !== PARTITION_COGNITION_DOCUMENT_VERSION)
    throw new PartitionStateIntegrityError("cognition-mismatch");
  let value: unknown;
  try {
    value = decodeNode(stored.document);
  } catch {
    throw new PartitionStateIntegrityError("cognition-mismatch");
  }
  if (
    !isRecord(value) ||
    value.kind !== COGNITION_KIND ||
    value.version !== PARTITION_COGNITION_DOCUMENT_VERSION ||
    !isRecord(value.scriptedCognition) ||
    sha256Hex(canonicalBytes(value)) !== stored.cognitionHash
  )
    throw new PartitionStateIntegrityError("cognition-mismatch");
  return value.scriptedCognition as unknown as ScriptedCognitionState;
}

/** `state` with the partition's private cognition record joined in, when one was read. */
export function joinPartitionCognition(
  state: WorldState,
  cognition: EncodedPartitionCognition | undefined,
): WorldState {
  return cognition === undefined
    ? state
    : { ...physicalWorldState(state), scriptedCognition: decodePartitionCognition(cognition) };
}

/** The hash a version-2 document records for its schedule queue. */
export function scheduleQueueHash(schedules: ScheduleQueue<WorldScheduledPayload>): string {
  return sha256Hex(canonicalBytes(schedules));
}

export function encodeScheduleItem(
  item: ScheduledItem<WorldScheduledPayload>,
): EncodedScheduleItem {
  return {
    scheduleId: item.id,
    idempotencyKey: item.idempotencyKey,
    ownerPartitionId: item.ownerPartitionId,
    dueAt: item.dueAt,
    priority: item.priority,
    tieBreakKey: item.tieBreakKey,
    kind: item.kind,
    payloadVersion: item.payloadVersion,
    catchUpClass: item.catchUpClass,
    ...(item.supersedes === undefined ? {} : { supersedes: item.supersedes }),
    item: encodeCanonicalNode(item),
    itemHash: sha256Hex(canonicalBytes(item)),
  };
}

/** The `public_scene` state document: the physical state only (see `encodePartitionCognition`). */
export function encodePartitionState(document: PartitionStateDocument): EncodedPartitionState {
  const value = {
    kind: DOCUMENT_KIND,
    version: PARTITION_STATE_DOCUMENT_VERSION,
    state: physicalWorldState(document.state),
    randomState: document.randomState,
    schedulesHash: scheduleQueueHash(document.schedules),
  };
  return {
    revision: document.state.revision,
    simulationTime: document.state.simulationTime,
    documentVersion: PARTITION_STATE_DOCUMENT_VERSION,
    document: encodeCanonicalNode(value),
    documentHash: sha256Hex(canonicalBytes(value)),
    stateHash: worldStateHash(document.state),
    schedules: document.schedules.map(encodeScheduleItem),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Ordinary records and arrays, as the kernel's inputs are built (decoded records have no prototype). */
export function plainValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainValue);
  if (isRecord(value)) {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) copy[key] = plainValue(value[key]);
    return copy;
  }
  return value;
}

function decodeNode(node: CanonicalNode): unknown {
  try {
    return plainValue(decodeCanonicalNode(node));
  } catch (error) {
    if (error instanceof CanonicalNodeError)
      throw new PartitionStateIntegrityError("malformed-document");
    throw error;
  }
}

/** A stored schedule row's item, checked against its hash and its indexed fields. */
function decodeScheduleItem(row: EncodedScheduleItem): ScheduledItem<WorldScheduledPayload> {
  const value = decodeNode(row.item);
  if (!isRecord(value)) throw new PartitionStateIntegrityError("schedule-mismatch");
  if (sha256Hex(canonicalBytes(value)) !== row.itemHash) {
    throw new PartitionStateIntegrityError("schedule-mismatch");
  }
  if (
    value.id !== row.scheduleId ||
    value.idempotencyKey !== row.idempotencyKey ||
    value.ownerPartitionId !== row.ownerPartitionId ||
    value.dueAt !== row.dueAt ||
    value.priority !== row.priority ||
    value.tieBreakKey !== row.tieBreakKey ||
    value.kind !== row.kind ||
    value.payloadVersion !== row.payloadVersion ||
    value.catchUpClass !== row.catchUpClass ||
    value.supersedes !== row.supersedes
  ) {
    throw new PartitionStateIntegrityError("schedule-mismatch");
  }
  return value as unknown as ScheduledItem<WorldScheduledPayload>;
}

/** Verify the stored material document independently of the external queue needed to resume execution. */
export function decodeStoredPartitionDocument(stored: Omit<EncodedPartitionState, "schedules">) {
  if (stored.documentVersion !== PARTITION_STATE_DOCUMENT_VERSION) {
    throw new PartitionStateIntegrityError("malformed-document");
  }
  const value = decodeNode(stored.document);
  if (
    !isRecord(value) ||
    value.kind !== DOCUMENT_KIND ||
    value.version !== PARTITION_STATE_DOCUMENT_VERSION ||
    !isRecord(value.state) ||
    typeof value.randomState !== "string" ||
    typeof value.schedulesHash !== "string"
  ) {
    throw new PartitionStateIntegrityError("malformed-document");
  }
  if (sha256Hex(canonicalBytes(value)) !== stored.documentHash) {
    throw new PartitionStateIntegrityError("document-hash-mismatch");
  }
  const state = value.state as unknown as WorldState;
  // A document written before issue 483 still embeds the cognition its whole-state hash covers; any
  // document written since is physical, hashed as such, with its cognition in a separate record.
  const legacy = state.scriptedCognition !== undefined;
  if (
    legacy
      ? legacyWorldStateHash(state) !== stored.stateHash
      : !worldStateHashMatches(state, stored.stateHash)
  ) {
    throw new PartitionStateIntegrityError("state-hash-mismatch");
  }
  if (state.revision !== stored.revision || state.simulationTime !== stored.simulationTime) {
    throw new PartitionStateIntegrityError("revision-mismatch");
  }
  return { state, randomState: value.randomState, schedulesHash: value.schedulesHash };
}

/**
 * Decodes a stored state document and its schedule rows and verifies them: the document hash over the
 * decoded value, the state hash, the stored revision, each row against its item, and the rebuilt queue
 * against the document's schedule hash (so a dropped, added or changed row is reported). The
 * partition's cognition record, when the reader could read it, is verified and joined into the state; a
 * document written before issue 483 keeps the cognition it embeds, under its whole-state hash. Any difference throws `PartitionStateIntegrityError`.
 */
export function decodePartitionState(
  stored: EncodedPartitionState,
  cognition?: EncodedPartitionCognition,
): PartitionStateDocument {
  const { state, randomState, schedulesHash } = decodeStoredPartitionDocument(stored);
  const legacy = state.scriptedCognition !== undefined;
  let schedules: ScheduleQueue<WorldScheduledPayload>;
  try {
    schedules = createScheduleQueue(stored.schedules.map(decodeScheduleItem));
  } catch (error) {
    if (error instanceof PartitionStateIntegrityError) throw error;
    throw new PartitionStateIntegrityError("schedule-mismatch");
  }
  if (scheduleQueueHash(schedules) !== schedulesHash) {
    throw new PartitionStateIntegrityError("schedule-mismatch");
  }
  return {
    state: legacy ? state : joinPartitionCognition(state, cognition),
    schedules: plainValue(schedules) as ScheduleQueue<WorldScheduledPayload>,
    randomState,
  };
}

/** One scheduled occurrence that left the queue. */
export interface ScheduleOccurrence {
  readonly scheduleId: string;
  readonly idempotencyKey: string;
}

/**
 * The schedule mutations that turn the stored queue into the kernel's new queue: occurrences that
 * left it or changed are `done`, new or changed occurrences are `put`. Applying `done` before `put`
 * keeps one pending entry per ID and ordering tuple at every step.
 */
export interface ScheduleChanges {
  readonly done: readonly ScheduleOccurrence[];
  readonly put: readonly EncodedScheduleItem[];
}

export function scheduleChanges(
  before: readonly EncodedScheduleItem[],
  after: readonly EncodedScheduleItem[],
): ScheduleChanges {
  const key = (item: ScheduleOccurrence) => `${item.scheduleId}\u0000${item.idempotencyKey}`;
  const previous = new Map(before.map((item) => [key(item), item.itemHash]));
  const next = new Map(after.map((item) => [key(item), item.itemHash]));
  return {
    done: before
      .filter((item) => next.get(key(item)) !== item.itemHash)
      .map(({ scheduleId, idempotencyKey }) => ({ scheduleId, idempotencyKey })),
    put: after.filter((item) => previous.get(key(item)) !== item.itemHash),
  };
}
