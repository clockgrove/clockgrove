import type { EventEnvelope, TenantId, TimelineId } from "@clockgrove/contracts";
import { decodeActorTargetBinding, decodeEventBytes } from "@clockgrove/contracts";
import {
  canonicalBytes,
  executeWorldKernel,
  sha256Hex,
  type UtilityDecisionResolution,
  type WorldKernelInput,
  type WorldKernelOutcome,
} from "@clockgrove/kernel";
import { decodeCanonicalNode, encodeCanonicalNode } from "./canonical-node.js";

/** Retain the scored subject's digest without duplicating the full trace on the receipt. */
export function encodeUtilityDecisions(decisions: readonly UtilityDecisionResolution[]) {
  return encodeCanonicalNode(
    decisions.map(({ trace, ...resolution }) => ({
      ...resolution,
      traceHash: sha256Hex(canonicalBytes(trace)),
    })),
  );
}

/** The decisions a receipt keeps, in the order they were taken. */
export function decodeUtilityDecisions(encoded: unknown) {
  const decisions = decodeCanonicalNode(encoded) as readonly Pick<
    UtilityDecisionResolution,
    "record"
  >[];
  if (!Array.isArray(decisions)) throw new Error("Missing utility decisions");
  return decisions;
}

/** Replay the receipt's ordered menus, including a terminal trial deferred by the event limit. */
export function replayUtilityCommand(
  input: WorldKernelInput,
  encoded: unknown,
  kernel: (input: WorldKernelInput) => WorldKernelOutcome = executeWorldKernel,
) {
  const decisions = decodeUtilityDecisions(encoded);
  const outcome = kernel({ ...input, utilityAnswers: decisions.map((item) => item.record) });
  // A different scored subject can offer identical keys. Bind the trace and dispatch order too.
  if (
    !outcome.ok ||
    sha256Hex(canonicalBytes(encodeUtilityDecisions(outcome.result.utilityDecisions ?? []))) !==
      sha256Hex(canonicalBytes(encoded))
  )
    throw new Error("Utility decisions changed during replay");
  return outcome;
}

export interface JournalReplayScope {
  readonly tenantId: TenantId;
  readonly timelineId: TimelineId;
}

export interface PositionedJournalEvent {
  readonly bytes: Uint8Array;
  readonly journalPosition: bigint;
}

/** Journal bytes are read in PostgreSQL ingestion order. */
export interface JournalEventReader {
  readPositionedEvents?(scope: JournalReplayScope): AsyncIterable<PositionedJournalEvent>;
  readEventBytes(scope: JournalReplayScope): AsyncIterable<Uint8Array>;
}

export interface ReplayEvidence<TState> {
  readonly state: TState;
  readonly eventCount: number;
  readonly lastJournalPosition?: bigint;
  readonly serializedState: string;
}

export async function replayJournal<TState>(
  reader: JournalEventReader,
  scope: JournalReplayScope,
  initialState: TState,
  reduce: (state: TState, event: EventEnvelope<string, unknown>) => TState,
): Promise<ReplayEvidence<TState>> {
  let state = initialState;
  let eventCount = 0;
  let lastJournalPosition: bigint | undefined;
  const rows = reader.readPositionedEvents?.(scope) ?? reader.readEventBytes(scope);
  for await (const row of rows) {
    const bytes = row instanceof Uint8Array ? row : row.bytes;
    const event = decodeEventBytes(bytes, actorDecodeOptions(bytes));
    if (event.tenantId !== scope.tenantId || event.timelineId !== scope.timelineId) {
      throw new Error("journal reader returned an event outside the requested replay scope");
    }
    const position = row instanceof Uint8Array ? event.journalPosition : row.journalPosition;
    if (
      position === undefined ||
      (event.journalPosition !== undefined && event.journalPosition !== position)
    ) {
      throw new Error("journal reader returned missing or inconsistent ingestion metadata");
    }
    if (lastJournalPosition !== undefined && position <= lastJournalPosition) {
      throw new Error("journal reader returned non-increasing ingestion positions");
    }
    state = reduce(state, event);
    eventCount += 1;
    lastJournalPosition = position;
  }
  return {
    state,
    eventCount,
    ...(lastJournalPosition === undefined ? {} : { lastJournalPosition }),
    serializedState: deterministicSerialize(state),
  };
}

export function actorDecodeOptions(bytes: Uint8Array) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const actor = (parsed as Record<string, unknown>).actor;
  if (typeof actor !== "object" || actor === null || Array.isArray(actor)) return {};
  const value = actor as Record<string, unknown>;
  return {
    actorBinding: decodeActorTargetBinding({
      tenantId: value.tenantId,
      worldId: value.worldId,
      timelineId: value.timelineId,
      kind: value.kind,
      id: value.id,
    }),
  };
}

/** Engineering choice: sorted JSON keys and decimal bigint strings. */
export function deterministicSerialize(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, normalize(item)]),
    );
  }
  return value;
}
