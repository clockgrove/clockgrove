import type { EventId } from "./ids.js";
import type { PrivacyCategory } from "./privacy.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  freeze,
  literal,
  nonNegativeInteger,
  record,
  string,
} from "./validation.js";

/**
 * Private cognitive events (`docs/protocols/cognitive-events.md`, Wave 6 §3 and §16): what an actor
 * perceived, remembers, takes as evidence and believes. Each is private canonical cognition: class
 * `private_cognition`, stored on the actor's cognitive stream, never in a partition's shared sequence.
 */
export const COGNITIVE_EVENT_SCHEMA_VERSION = 1;

/** The privacy class of every cognitive event. */
export const COGNITIVE_PRIVACY_CLASS = "private_cognition" satisfies PrivacyCategory;

/** Each cognitive event type and the member naming its subject, in UTF-16 order of type. */
export const COGNITIVE_EVENT_SUBJECTS = Object.freeze({
  BeliefRevised: "beliefId",
  EpisodeRecorded: "episodeId",
  EvidenceReferenced: "evidenceId",
  PerceptionRecorded: "perceptionId",
} as const);

export type CognitiveEventType = keyof typeof COGNITIVE_EVENT_SUBJECTS;

export const COGNITIVE_EVENT_TYPES: readonly CognitiveEventType[] = Object.freeze(
  Object.keys(COGNITIVE_EVENT_SUBJECTS) as CognitiveEventType[],
);

export function isCognitiveEventType(type: string): type is CognitiveEventType {
  return Object.hasOwn(COGNITIVE_EVENT_SUBJECTS, type);
}

/** Wave 6 §9 acquisition methods. */
export const COGNITIVE_ACQUISITION_METHODS = [
  "direct-perception",
  "testimony",
  "teaching",
  "demonstration",
  "inference",
  "document-tool",
  "inherited-policy",
  "consolidation",
] as const;
export type CognitiveAcquisitionMethod = (typeof COGNITIVE_ACQUISITION_METHODS)[number];

export const COGNITIVE_EPISTEMIC_LABELS = ["direct", "hearsay", "inferred"] as const;
export type CognitiveEpistemicLabel = (typeof COGNITIVE_EPISTEMIC_LABELS)[number];

/** A source the event derives from: a journal event or a perception, at the revision read. */
export interface CognitiveSource {
  readonly kind: "event" | "perception";
  readonly id: string;
  readonly revision: number;
}

/** Required provenance of every cognitive event (`payload.provenance`). */
export interface CognitiveProvenance {
  readonly ownerActorId: string;
  readonly sources: readonly CognitiveSource[];
  readonly acquisition: CognitiveAcquisitionMethod;
  readonly epistemic: CognitiveEpistemicLabel;
  readonly policyVersion: string;
  /** The model version that produced it; `none` for a deterministic step. */
  readonly modelVersion: string;
}

/** One cognitive event as appended to an actor's cognitive stream. */
export interface CognitiveEventDraft {
  readonly schemaVersion: typeof COGNITIVE_EVENT_SCHEMA_VERSION;
  readonly eventId: EventId;
  readonly type: CognitiveEventType;
  /** The owning actor; equal to `payload.provenance.ownerActorId`. */
  readonly actorId: string;
  readonly simulationTime: bigint;
  readonly privacyClass: PrivacyCategory;
  readonly payloadHash: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

const PROVENANCE_KEYS = [
  "ownerActorId",
  "sources",
  "acquisition",
  "epistemic",
  "policyVersion",
  "modelVersion",
] as const;

/** Decodes required provenance; any missing or malformed member throws `ContractDecodeError`. */
export function decodeCognitiveProvenance(
  value: unknown,
  path = "payload.provenance",
): CognitiveProvenance {
  const input = record(value, path);
  exactKeys(input, PROVENANCE_KEYS, [], path);
  const sources = array(input.sources, `${path}.sources`, (item, itemPath) => {
    const source = record(item, itemPath);
    exactKeys(source, ["kind", "id", "revision"], [], itemPath);
    return freeze({
      kind: literal(source.kind, ["event", "perception"] as const, `${itemPath}.kind`),
      id: string(source.id, `${itemPath}.id`),
      revision: nonNegativeInteger(source.revision, `${itemPath}.revision`),
    });
  });
  if (sources.length === 0) throw new ContractDecodeError(`${path}.sources`, "expected a source");
  return freeze({
    ownerActorId: string(input.ownerActorId, `${path}.ownerActorId`),
    sources,
    acquisition: literal(input.acquisition, COGNITIVE_ACQUISITION_METHODS, `${path}.acquisition`),
    epistemic: literal(input.epistemic, COGNITIVE_EPISTEMIC_LABELS, `${path}.epistemic`),
    policyVersion: string(input.policyVersion, `${path}.policyVersion`),
    modelVersion: string(input.modelVersion, `${path}.modelVersion`),
  });
}

export type CognitiveEventProblem = "cognitive-privacy-class" | "cognitive-provenance-missing";

/**
 * The first contract rule a cognitive event breaks, or `undefined`: its class must be
 * `private_cognition`, and its payload must carry the type's subject ID and decodable provenance
 * owned by `actorId`.
 */
export function cognitiveEventProblem(event: {
  readonly type: CognitiveEventType;
  readonly privacyClass: string;
  readonly actorId?: string;
  readonly payload: unknown;
}): CognitiveEventProblem | undefined {
  if (event.privacyClass !== COGNITIVE_PRIVACY_CLASS) return "cognitive-privacy-class";
  try {
    const payload = record(event.payload, "payload");
    string(payload[COGNITIVE_EVENT_SUBJECTS[event.type]], "payload.subject");
    const provenance = decodeCognitiveProvenance(payload.provenance);
    if (event.actorId !== undefined && provenance.ownerActorId !== event.actorId)
      return "cognitive-provenance-missing";
  } catch (error) {
    if (error instanceof ContractDecodeError) return "cognitive-provenance-missing";
    throw error;
  }
  return undefined;
}
