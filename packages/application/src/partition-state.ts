import type { ScriptedCognitionState, WorldState } from "@clockgrove/domain";
import { physicalWorldState, scriptedAbout } from "@clockgrove/domain";
import type { ScheduledItem, ScheduleQueue, WorldScheduledPayload } from "@clockgrove/kernel";
import {
  canonicalBytes,
  canonicalDocument,
  canonicalSerialize,
  createScheduleQueue,
  RowStoreError,
  recordedFingerprints,
  rowedTables,
  sha256Hex,
  WORLD_HEADER_KEY,
  WORLD_HEADER_TABLE,
  worldRows,
  worldStateFingerprint,
  worldValueFromRows,
} from "@clockgrove/kernel";

import type { CanonicalNode } from "./canonical-node.js";
import { CanonicalNodeError, decodeCanonicalNode, encodeCanonicalNode } from "./canonical-node.js";

/**
 * Version 3 keeps the world's header row, the named random state and the hash of the schedule queue in
 * the document. Every other row of the world (one per thing and per-thing record, issue 1964) is
 * stored on its own, as each scheduled occurrence is (Wave 2 plan §7.3).
 */
export const PARTITION_STATE_DOCUMENT_VERSION = 3;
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

/** One row of a stored world: its table and key, and the typed canonical node of its value. */
export interface EncodedStateRow {
  readonly table: string;
  readonly key: string;
  readonly value: CanonicalNode;
}

/**
 * A partition's state as stored: the canonical node of its document, the world's rows, its schedule
 * rows and the hashes that verify them.
 */
export interface EncodedPartitionState {
  /** The kernel revision; the partition revision clients see. */
  readonly revision: bigint;
  readonly simulationTime: bigint;
  readonly documentVersion: number;
  readonly document: CanonicalNode;
  /** Lowercase hex SHA-256 of the canonical bytes of the document, which leaves the rows out. */
  readonly documentHash: string;
  /** The living partition hash (`worldStateHash`); it covers the header and every row. */
  readonly stateHash: string;
  /** Every row of the physical state but its header, sorted by table then key. */
  readonly rows: readonly EncodedStateRow[];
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
 * The living partition hash for a world state: the kernel's fingerprint of the rows of its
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
 * Whether `state` has the recorded hash: its state hash; for one an immutable record (a branch's
 * manifest, a snapshot) took of an older row layout, the fingerprint of that layout, which no upgrade
 * can record again; for a hash recorded before issue 1964, the
 * SHA-256 of its physical part; for one recorded before issue 483, the hash of the whole state when it
 * holds the cognition that hash covered.
 */
export function worldStateHashMatches(state: WorldState, recorded: string): boolean {
  return (
    worldStateHash(state) === recorded ||
    ((state.lifecycle ?? state.elements) !== undefined &&
      recordedFingerprints(state).includes(recorded)) ||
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

/**
 * `state` with the partition's private cognition record joined in, when one was read. The stored record
 * is as it was at birth, so its entries about things that have gone since are left out.
 */
export function joinPartitionCognition(
  state: WorldState,
  cognition: EncodedPartitionCognition | undefined,
): WorldState {
  if (cognition === undefined) return state;
  const here = new Set<string>(state.entities.map(({ objectId }) => objectId));
  return {
    ...physicalWorldState(state),
    scriptedCognition: scriptedAbout(decodePartitionCognition(cognition), (id) => here.has(id)),
  };
}

/** The hash a version-2 document records for its schedule queue. */
export function scheduleQueueHash(schedules: ScheduleQueue<WorldScheduledPayload>): string {
  return sha256Hex(canonicalBytes(schedules));
}

export function encodeScheduleItem(
  item: ScheduledItem<WorldScheduledPayload>,
): EncodedScheduleItem {
  const encoded = canonicalDocument(item);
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
    item: encoded.node,
    itemHash: sha256Hex(encoded.bytes),
  };
}

const byAddress = (left: EncodedStateRow, right: EncodedStateRow): number =>
  left.table < right.table
    ? -1
    : left.table > right.table
      ? 1
      : left.key < right.key
        ? -1
        : left.key > right.key
          ? 1
          : 0;

/** The rows of a state's physical part, encoded and sorted, and the header row left out of them. */
export function encodePartitionRows(state: WorldState): {
  readonly header: unknown;
  readonly rows: readonly EncodedStateRow[];
} {
  let header: unknown;
  const rows: EncodedStateRow[] = [];
  for (const [table, key, value] of worldRows(physicalWorldState(state)))
    if (table === WORLD_HEADER_TABLE) header = value;
    else rows.push({ table, key, value: encodeCanonicalNode(value) });
  return { header, rows: rows.sort(byAddress) };
}

type StateDocument = Pick<
  EncodedPartitionState,
  "documentVersion" | "document" | "documentHash" | "schedules"
>;

/**
 * The stored document over the physical state's header row, with the schedule rows beside it. The
 * document is encoded and hashed when first read: of a batch's acts, only the last one's is written.
 */
export function encodeStateDocument(
  header: unknown,
  document: Omit<PartitionStateDocument, "state">,
): StateDocument {
  let encoded: Pick<StateDocument, "document" | "documentHash"> | undefined;
  const read = () => {
    if (encoded === undefined) {
      const { node, bytes } = canonicalDocument({
        kind: DOCUMENT_KIND,
        version: PARTITION_STATE_DOCUMENT_VERSION,
        header,
        randomState: document.randomState,
        schedulesHash: scheduleQueueHash(document.schedules),
      });
      encoded = { document: node, documentHash: sha256Hex(bytes) };
    }
    return encoded;
  };
  return {
    documentVersion: PARTITION_STATE_DOCUMENT_VERSION,
    get document() {
      return read().document;
    },
    get documentHash() {
      return read().documentHash;
    },
    schedules: document.schedules.map(encodeScheduleItem),
  };
}

/** The `public_scene` state: the physical state only (see `encodePartitionCognition`). */
export function encodePartitionState(document: PartitionStateDocument): EncodedPartitionState {
  const { header, rows } = encodePartitionRows(document.state);
  return Object.assign(encodeStateDocument(header, document), {
    revision: document.state.revision,
    simulationTime: document.state.simulationTime,
    stateHash: worldStateHash(document.state),
    rows,
  });
}

/** The state an act leaves. A trial saves nothing, so only its revision and time are made. */
export function leftState(
  { trial }: { readonly trial?: true },
  document: PartitionStateDocument,
): EncodedPartitionState {
  if (!trial) return encodePartitionState(document);
  const { revision, simulationTime } = document.state;
  return {
    revision,
    simulationTime,
    documentVersion: PARTITION_STATE_DOCUMENT_VERSION,
    document: ["null"],
    documentHash: "",
    stateHash: "",
    rows: [],
    schedules: [],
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

/** Whether a decoded state has the hash, revision and time it was stored under. */
export function verifyDecodedState(
  state: WorldState,
  stored: Pick<EncodedPartitionState, "stateHash" | "revision" | "simulationTime">,
): void {
  // A state written before issue 483 still embeds the cognition its whole-state hash covers; any
  // state written since is physical, hashed as such, with its cognition in a separate record.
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
}

/**
 * A stored document of the given version, verified against its hash: its body (the world's header, or
 * a snapshot's whole state), its random state and its schedule hash.
 */
export function decodeStateDocument(
  stored: Pick<EncodedPartitionState, "documentVersion" | "document" | "documentHash">,
  version: number,
  body: "header" | "state",
) {
  if (stored.documentVersion !== version) {
    throw new PartitionStateIntegrityError("malformed-document");
  }
  const value = decodeNode(stored.document);
  if (
    !isRecord(value) ||
    value.kind !== DOCUMENT_KIND ||
    value.version !== version ||
    !isRecord(value[body]) ||
    typeof value.randomState !== "string" ||
    typeof value.schedulesHash !== "string"
  ) {
    throw new PartitionStateIntegrityError("malformed-document");
  }
  if (sha256Hex(canonicalBytes(value)) !== stored.documentHash) {
    throw new PartitionStateIntegrityError("document-hash-mismatch");
  }
  return {
    body: value[body],
    randomState: value.randomState,
    schedulesHash: value.schedulesHash,
  };
}

/**
 * What a stored document's header holds of the world, without its rows: every part of the state but
 * the per-thing collections. The document hash verifies it; only the whole state has a state hash.
 */
export function decodeStoredPartitionHeader(
  stored: Pick<
    EncodedPartitionState,
    "documentVersion" | "document" | "documentHash" | "revision" | "simulationTime"
  >,
): Partial<WorldState> & Pick<WorldState, "simulationTime"> {
  const { body } = decodeStateDocument(stored, PARTITION_STATE_DOCUMENT_VERSION, "header");
  if (!isRecord(body.state)) throw new PartitionStateIntegrityError("malformed-document");
  const state = body.state as unknown as WorldState;
  if (state.revision !== stored.revision || state.simulationTime !== stored.simulationTime)
    throw new PartitionStateIntegrityError("revision-mismatch");
  return state;
}

/** Verify the stored material state independently of the external queue needed to resume execution. */
export function decodeStoredPartitionDocument(stored: Omit<EncodedPartitionState, "schedules">) {
  const { body, randomState, schedulesHash } = decodeStateDocument(
    stored,
    PARTITION_STATE_DOCUMENT_VERSION,
    "header",
  );
  let state: WorldState;
  try {
    state = worldValueFromRows([
      [WORLD_HEADER_TABLE, WORLD_HEADER_KEY, body],
      ...stored.rows.map(({ table, key, value }) => [table, key, decodeNode(value)] as const),
    ]);
  } catch (error) {
    if (error instanceof RowStoreError)
      throw new PartitionStateIntegrityError("malformed-document");
    throw error;
  }
  verifyDecodedState(state, stored);
  // An act writes only the rows it changes, so one on another layout would lose what it left behind.
  if (canonicalSerialize(rowedTables(state)) !== canonicalSerialize(body.rowed))
    throw new PartitionStateIntegrityError("malformed-document");
  return { state, randomState, schedulesHash };
}

/**
 * Decodes a stored state document, its world rows and its schedule rows and verifies them: the
 * document hash over the decoded value, the state hash over the header and every row, the stored revision, each row against its item, and the rebuilt queue
 * against the document's schedule hash (so a dropped, added or changed row is reported). The
 * partition's cognition record, when the reader could read it, is verified and joined into the state; a
 * document written before issue 483 keeps the cognition it embeds, under its whole-state hash. Any difference throws `PartitionStateIntegrityError`.
 */
export function decodePartitionState(
  stored: EncodedPartitionState,
  cognition?: EncodedPartitionCognition,
): PartitionStateDocument {
  return resumePartitionState(decodeStoredPartitionDocument(stored), stored.schedules, cognition);
}

/** A verified state with its queue, rebuilt and checked, and its private cognition joined in. */
export function resumePartitionState(
  decoded: ReturnType<typeof decodeStoredPartitionDocument>,
  rows: readonly EncodedScheduleItem[],
  cognition?: EncodedPartitionCognition,
): PartitionStateDocument {
  const { state, randomState, schedulesHash } = decoded;
  const legacy = state.scriptedCognition !== undefined;
  let schedules: ScheduleQueue<WorldScheduledPayload>;
  try {
    schedules = createScheduleQueue(rows.map(decodeScheduleItem));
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

/**
 * The world rows an act changed: `put` are new or changed, `removed` left the world. A commit writes
 * these and no other row, so its size follows the act and never the world.
 */
export interface StateRowChanges {
  readonly put: readonly EncodedStateRow[];
  readonly removed: readonly Pick<EncodedStateRow, "table" | "key">[];
}

/** Whether two canonical nodes are the same value. */
function sameNode(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  return left.every((item, index) => sameNode(item, right[index]));
}

/** The changes that turn the rows of `before` into those of `after`; both are sorted by address. */
export function stateRowChanges(
  before: readonly EncodedStateRow[],
  after: readonly EncodedStateRow[],
): StateRowChanges {
  const put: EncodedStateRow[] = [];
  const removed: Pick<EncodedStateRow, "table" | "key">[] = [];
  let at = 0;
  const leave = ({ table, key }: EncodedStateRow) => removed.push({ table, key });
  for (const row of after) {
    while (at < before.length && byAddress(before[at]!, row) < 0) leave(before[at++]!);
    const old = before[at];
    if (old !== undefined && byAddress(old, row) === 0) {
      at += 1;
      if (sameNode(old.value, row.value)) continue;
    }
    put.push(row);
  }
  for (; at < before.length; at += 1) leave(before[at]!);
  return { put, removed };
}

/** A partition's world rows as PostgreSQL returns them, `[table, key, value]` each, sorted by address. */
export function decodeStateRows(value: unknown): readonly EncodedStateRow[] {
  if (!Array.isArray(value)) throw new PartitionStateIntegrityError("malformed-document");
  return value
    .map((row: unknown): EncodedStateRow => {
      if (
        !Array.isArray(row) ||
        row.length !== 3 ||
        typeof row[0] !== "string" ||
        typeof row[1] !== "string" ||
        !Array.isArray(row[2])
      )
        throw new PartitionStateIntegrityError("malformed-document");
      return { table: row[0], key: row[1], value: row[2] as CanonicalNode };
    })
    .sort(byAddress);
}
