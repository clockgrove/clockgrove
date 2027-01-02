import type { AttributionEnvelope, CommandEnvelope, CommandId } from "@clockgrove/contracts";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { GamePerson } from "@clockgrove/domain";
import type { GameWorld, WorldContinuation } from "@clockgrove/kernel";
import { canonicalBytes, settledContinuation, sha256Hex } from "@clockgrove/kernel";

import { TRUSTED_ID_PREFIX } from "./authority-decision.js";
import type { CanonicalNode } from "./canonical-node.js";
import { CanonicalNodeError, decodeCanonicalNode, encodeCanonicalNode } from "./canonical-node.js";
import {
  type PartitionStateDocument,
  PartitionStateIntegrityError,
  plainValue,
} from "./partition-state.js";

const CONTINUATION_KIND = "clockgrove.world-continuation";
const CONTINUATION_VERSION = 1;

/**
 * The open continuation of an incomplete kernel result. The kernel binds a continuation to the
 * command and attribution of the call that stopped, so the record keeps both: each chunk calls the
 * kernel with the origin command and its kernel attribution, and journals under its own trusted ID.
 */
export interface WorldContinuationRecord {
  /** The command whose kernel call stopped (a client command or a trusted advance). */
  readonly originCommand: CommandEnvelope<string, unknown>;
  /** The kernel attribution of the origin call, sealed with the origin's decision. */
  readonly attribution: AttributionEnvelope;
  /** The number of the next chunk, from 1. */
  readonly chunk: number;
  /** The undo line it goes on from, once an undo brought it back: what ran of it before keeps its IDs. */
  readonly line?: bigint;
  readonly continuation: WorldContinuation;
  /** What the command's earlier chunks leave for its last to settle, in a world with games. */
  readonly games?: GamesBefore;
  /** Standing acts settle once, at the end of the advance. Keep the first interruption per player. */
  readonly standing?: {
    readonly from: bigint;
    readonly endings: readonly { cause: string; ended: string; by: string }[];
  };
}

/** What the committed chunks of an unfinished command did to a world's games. */
export interface GamesBefore {
  /** The world time the command began at. */
  readonly from: bigint;
  /** One fact per listener, transition and sound until the command settles. */
  readonly residentActs?: GameWorld["residentActs"];
  readonly hearings: readonly (GamePerson & {
    is: "sound-stopped" | "sound-returned";
    sound: string;
  })[];
  /** The games their events start, and who did each; `null` for the world itself. */
  readonly starts: readonly { readonly game: string; readonly by: GamePerson | null }[];
}

/** A continuation as stored on the partition state, keyed by the trusted ID of its next chunk. */
export interface EncodedWorldContinuation {
  readonly commandId: CommandId;
  readonly document: CanonicalNode;
  /** Lowercase hex SHA-256 of the canonical bytes of the record. */
  readonly documentHash: string;
}

/**
 * The trusted command ID of chunk `chunk` of the origin command, with the undo line it runs on when an
 * undo brought the command back unfinished. A retry derives the same ID.
 */
export function continuationCommandId(
  originCommandId: string,
  chunk: number,
  line?: bigint,
): CommandId {
  const on = line === undefined ? "" : `/${line}`;
  return decodeOpaqueId(`${continuationIdPrefix(originCommandId)}${chunk}${on}`, "CommandId");
}

/** The origin's chunk IDs are this prefix and the chunk number, from 1 without gaps. */
export function continuationIdPrefix(originCommandId: string): string {
  return `${TRUSTED_ID_PREFIX}continue:${originCommandId}:`;
}

/** The origin, number and undo line that a chunk's ID names; `undefined` for any other command's ID. */
export function continuationChunkOf(
  commandId: string,
): (Pick<WorldContinuationRecord, "chunk" | "line"> & { readonly origin: string }) | undefined {
  const prefix = `${TRUSTED_ID_PREFIX}continue:`;
  if (!commandId.startsWith(prefix)) return undefined;
  const [, origin, number, line] =
    /^(.+):([1-9]\d*)(?:\/(\d+))?$/su.exec(commandId.slice(prefix.length)) ?? [];
  const chunk = Number(number);
  if (origin === undefined || !Number.isSafeInteger(chunk))
    throw new TypeError("malformed continuation command ID");
  return { origin, chunk, ...(line !== undefined && { line: BigInt(line) }) };
}

/** Derives the next receipt ID from the ID of a command whose kernel call stopped. */
export function nextContinuationCommandId(commandId: CommandId): CommandId {
  const stopped = continuationChunkOf(commandId);
  if (stopped === undefined) return continuationCommandId(commandId, 1);
  return continuationCommandId(stopped.origin, stopped.chunk + 1, stopped.line);
}

/** An unfinished command that an undo to `line` brought back, as it goes on from the state left there. */
export function resumedContinuation(
  record: WorldContinuationRecord,
  line: bigint,
  { state, schedules }: Pick<PartitionStateDocument, "state" | "schedules">,
): EncodedWorldContinuation {
  const continuation = { ...record.continuation, expectedRevision: state.revision };
  return encodeWorldContinuation({
    ...record,
    line,
    continuation: settledContinuation(continuation, state, schedules),
  });
}

export function encodeWorldContinuation(record: WorldContinuationRecord): EncodedWorldContinuation {
  const value = { kind: CONTINUATION_KIND, version: CONTINUATION_VERSION, ...record };
  return {
    commandId: continuationCommandId(record.originCommand.commandId, record.chunk, record.line),
    document: encodeCanonicalNode(value),
    documentHash: sha256Hex(canonicalBytes(value)),
  };
}

/** Decodes a stored continuation and verifies its hash and next-chunk ID. */
export function decodeWorldContinuation(stored: EncodedWorldContinuation): WorldContinuationRecord {
  let value: unknown;
  try {
    value = plainValue(decodeCanonicalNode(stored.document));
  } catch (error) {
    if (error instanceof CanonicalNodeError)
      throw new PartitionStateIntegrityError("malformed-document");
    throw error;
  }
  if (sha256Hex(canonicalBytes(value)) !== stored.documentHash) {
    throw new PartitionStateIntegrityError("document-hash-mismatch");
  }
  const record = value as Partial<WorldContinuationRecord> & { kind?: unknown; version?: unknown };
  if (
    record.kind !== CONTINUATION_KIND ||
    record.version !== CONTINUATION_VERSION ||
    typeof record.originCommand !== "object" ||
    typeof record.attribution !== "object" ||
    typeof record.continuation !== "object" ||
    typeof record.chunk !== "number" ||
    continuationCommandId(String(record.originCommand?.commandId), record.chunk, record.line) !==
      stored.commandId
  ) {
    throw new PartitionStateIntegrityError("malformed-document");
  }
  const { originCommand, attribution, chunk, line, continuation, games, standing } =
    record as WorldContinuationRecord;
  return {
    originCommand,
    attribution,
    chunk,
    ...(line !== undefined && { line }),
    continuation,
    ...(games && { games }),
    ...(standing && { standing }),
  };
}
