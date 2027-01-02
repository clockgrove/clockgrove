import type { CognitiveEventDraft, EventId, EventTypeRegistry } from "@clockgrove/contracts";
import {
  cognitiveEventProblem,
  EventTypeResolutionError,
  encodeCanonicalNode,
  encodeCanonicalNodeJson,
  encodeCanonicalNodeOfNodeJson,
  isCognitiveEventType,
  resolveEventType,
} from "@clockgrove/contracts";
import { canonicalBytes, canonicalTextBytes, sha256Hex } from "@clockgrove/kernel";

import type {
  Journal,
  JournalEventDraft,
  JournalExecuteRequest,
  JournalExecuteResult,
} from "./journal.js";

export type JournalDraftRefusalReason =
  | "payload-hash-mismatch"
  | "unknown-event-type"
  | "unknown-event-version"
  | "payload-not-json-stable"
  /** A cognitive event whose class is not `private_cognition`. */
  | "cognitive-privacy-class"
  /** A cognitive event at a schema version other than the one its type is registered at. */
  | "cognitive-schema-version"
  /** A cognitive event without its subject ID or complete provenance owned by its actor. */
  | "cognitive-provenance-missing"
  /** A valid cognitive event offered to the shared journal: it appends only to a cognitive stream. */
  | "cognitive-event-route";

export class JournalDraftRefusedError extends Error {
  constructor(
    readonly reason: JournalDraftRefusalReason,
    readonly eventId: EventId,
  ) {
    super(`journal draft ${eventId} was refused: ${reason}`);
    this.name = "JournalDraftRefusedError";
  }
}

/** The hash of each payload `sealPayload` froze: neither can change, so neither is worked out again. */
const sealed = new WeakMap<object, string>();

/** `sha256:` plus the lowercase hex SHA-256 of the payload's kernel canonical bytes. */
export function computePayloadHash(payload: unknown): string {
  const known = typeof payload === "object" && payload !== null ? sealed.get(payload) : undefined;
  return known ?? `sha256:${sha256Hex(canonicalBytes(payload))}`;
}

/**
 * The payload of a new kernel event, frozen whole, with the text `beside` it, and its hash, so its
 * journal check need not hash it again. Its node is encoded for the hash as it was made.
 */
export function sealKernelPayload(
  event: unknown,
  beside: Readonly<Record<string, string>>,
): { readonly payload: Readonly<Record<string, unknown>>; readonly hash: string } {
  const kernelEvent = encodeCanonicalNode(event);
  const payload = { kernelEvent, ...beside };
  const fields = Object.keys(payload)
    .sort()
    .map(
      (key) =>
        `[${JSON.stringify(key)},${key === "kernelEvent" ? encodeCanonicalNodeOfNodeJson(kernelEvent) : encodeCanonicalNodeJson(beside[key])}]`,
    );
  const hash = `sha256:${sha256Hex(canonicalTextBytes(`["record",[${fields.join(",")}]]`))}`;
  freezeWhole(payload);
  sealed.set(payload, hash);
  return { payload, hash };
}

function freezeWhole(value: object): void {
  Object.freeze(value);
  for (const item of Object.values(value) as unknown[])
    if (typeof item === "object" && item !== null) freezeWhole(item);
}

/**
 * The hash of a payload that may be stored. The stored form is its JSON text, so its canonical bytes
 * must survive that round trip: those of what canonical bytes can encode but a bigint, map or set.
 */
function storableHash(payload: unknown): string | undefined {
  try {
    const hash = computePayloadHash(payload);
    return isJsonData(payload) ? hash : undefined;
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

function isJsonData(value: unknown): boolean {
  if (typeof value === "object" && value !== null && sealed.has(value)) return true;
  if (typeof value === "bigint" || value instanceof Map || value instanceof Set) return false;
  if (typeof value !== "object" || value === null) return true;
  return (Object.values(value) as unknown[]).every(isJsonData);
}

function verifyDraft(
  draft: Pick<JournalEventDraft, "eventId" | "type" | "payload" | "payloadHash"> & {
    readonly schemaVersion: number;
  },
  registry: EventTypeRegistry,
): void {
  try {
    resolveEventType(registry, draft.type, draft.schemaVersion);
  } catch (error) {
    if (error instanceof EventTypeResolutionError) {
      throw new JournalDraftRefusedError(
        error.reason === "unknown-type" ? "unknown-event-type" : "unknown-event-version",
        draft.eventId,
      );
    }
    throw error;
  }
  const hash = storableHash(draft.payload);
  if (hash === undefined) {
    throw new JournalDraftRefusedError("payload-not-json-stable", draft.eventId);
  }
  if (draft.payloadHash !== hash) {
    throw new JournalDraftRefusedError("payload-hash-mismatch", draft.eventId);
  }
}

/**
 * The single application-layer check of a journal request. It has no side effects and either
 * returns or throws for the first refused draft, so a request is accepted or refused as a whole.
 */
export function verifyJournalRequest(
  request: JournalExecuteRequest<string, unknown, unknown>,
  registry: EventTypeRegistry,
): void {
  for (const draft of request.events) {
    if (isCognitiveEventType(draft.type)) {
      throw new JournalDraftRefusedError(
        cognitiveEventProblem({ ...draft, type: draft.type }) ?? "cognitive-event-route",
        draft.eventId,
      );
    }
    verifyDraft(draft, registry);
  }
}

/**
 * The check of a batch of cognitive events before any is appended, with no side effects: each must
 * be a registered cognitive type at its one schema version, `private_cognition`, carry its subject
 * ID and complete provenance owned by its actor, and match its payload hash. It throws for the first
 * refused draft.
 */
export function verifyCognitiveEvents(
  drafts: readonly CognitiveEventDraft[],
  registry: EventTypeRegistry,
): void {
  for (const draft of drafts) {
    if (!isCognitiveEventType(draft.type))
      throw new JournalDraftRefusedError("unknown-event-type", draft.eventId);
    const problem = cognitiveEventProblem(draft);
    if (problem !== undefined) throw new JournalDraftRefusedError(problem, draft.eventId);
    verifyDraft(draft, registry);
  }
}

/** A Journal that verifies every request before the inner Journal sees it. */
export class VerifiedJournal implements Journal {
  constructor(
    private readonly inner: Journal,
    private readonly registry: EventTypeRegistry,
  ) {}

  async execute<TResult>(
    request: JournalExecuteRequest<string, unknown, TResult>,
  ): Promise<JournalExecuteResult<TResult>> {
    verifyJournalRequest(request, this.registry);
    return await this.inner.execute(request);
  }
}
