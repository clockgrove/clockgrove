import type { EventId } from "./ids.js";
import type { PrivacyCategory } from "./privacy.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  freeze,
  literal,
  nonNegativeInteger,
  optional,
  record,
  string,
} from "./validation.js";

/**
 * Private cognitive events (`docs/protocols/cognitive-events.md`, Wave 6 §3 and §16): what an actor
 * perceived, remembers, takes as evidence and believes. Each is private canonical cognition: class
 * `private_cognition`, stored on the actor's cognitive stream, never in a partition's shared sequence.
 */
export const COGNITIVE_EVENT_SCHEMA_VERSION = 1;

/** `PerceptionRecorded` carries a body from version 2. */
export const PERCEPTION_RECORDED_SCHEMA_VERSION = 2;

/** `EpisodeRecorded` carries a body from version 2. */
export const EPISODE_RECORDED_SCHEMA_VERSION = 2;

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

/** The schema version a cognitive event type is registered at. */
export function cognitiveEventSchemaVersion(type: CognitiveEventType): number {
  if (type === "PerceptionRecorded") return PERCEPTION_RECORDED_SCHEMA_VERSION;
  if (type === "EpisodeRecorded") return EPISODE_RECORDED_SCHEMA_VERSION;
  return COGNITIVE_EVENT_SCHEMA_VERSION;
}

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
  readonly schemaVersion: number;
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

export const PERCEPTION_DETAIL_LEVELS = ["full", "reduced", "none"] as const;
export type PerceptionDetailLevel = (typeof PERCEPTION_DETAIL_LEVELS)[number];

export const PERCEPTION_MODALITIES = [
  "sight",
  "sound",
  "smell",
  "touch",
  "social",
  "system",
  "interpreted",
] as const;
export type PerceptionModality = (typeof PERCEPTION_MODALITIES)[number];

/** What the actor perceived of the event; present unless the detail level is `none`. */
export interface PerceivedEvent {
  readonly simulationTime: number;
  readonly spaceId: string;
  readonly regionIds: readonly string[];
  /** Only at `full` detail, and only when the event has one. */
  readonly actorId?: string;
  readonly targetId?: string;
}

/** The version-2 payload of `PerceptionRecorded`. */
export interface PerceptionRecordedPayload {
  readonly perceptionId: string;
  readonly provenance: CognitiveProvenance;
  readonly sourceEventId: string;
  readonly sourceEventType: string;
  readonly sourceRevision: number;
  readonly reasonCode: string;
  readonly detailLevel: PerceptionDetailLevel;
  readonly modality: PerceptionModality;
  readonly resolverVersion: string;
  readonly perceived?: PerceivedEvent;
}

/** Decodes a version-2 `PerceptionRecorded` payload; any breach throws `ContractDecodeError`. */
export function decodePerceptionRecorded(
  payload: unknown,
  path = "payload",
): PerceptionRecordedPayload {
  const input = record(payload, path);
  const detailLevel = literal(input.detailLevel, PERCEPTION_DETAIL_LEVELS, `${path}.detailLevel`);
  exactKeys(
    input,
    [
      "perceptionId",
      "provenance",
      "sourceEventId",
      "sourceEventType",
      "sourceRevision",
      "reasonCode",
      "detailLevel",
      "modality",
      "resolverVersion",
    ],
    detailLevel === "none" ? [] : ["perceived"],
    path,
  );
  const provenance = decodeCognitiveProvenance(input.provenance, `${path}.provenance`);
  const sourceEventId = string(input.sourceEventId, `${path}.sourceEventId`);
  const sourceRevision = nonNegativeInteger(input.sourceRevision, `${path}.sourceRevision`);
  const source = provenance.sources.find(
    (candidate) => candidate.kind === "event" && candidate.id === sourceEventId,
  );
  if (source === undefined)
    throw new ContractDecodeError(`${path}.sourceEventId`, "expected an event provenance source");
  if (source.revision !== sourceRevision)
    throw new ContractDecodeError(`${path}.sourceRevision`, "expected the source revision");
  const perceived =
    detailLevel === "none" ? undefined : decodePerceived(input.perceived, detailLevel, path);
  return freeze({
    perceptionId: string(input.perceptionId, `${path}.perceptionId`),
    provenance,
    sourceEventId,
    sourceEventType: string(input.sourceEventType, `${path}.sourceEventType`),
    sourceRevision,
    reasonCode: string(input.reasonCode, `${path}.reasonCode`),
    detailLevel,
    modality: literal(input.modality, PERCEPTION_MODALITIES, `${path}.modality`),
    resolverVersion: string(input.resolverVersion, `${path}.resolverVersion`),
    ...(perceived === undefined ? {} : { perceived }),
  });
}

function decodePerceived(
  value: unknown,
  detailLevel: "full" | "reduced",
  parent: string,
): PerceivedEvent {
  const path = `${parent}.perceived`;
  const input = record(value, path);
  exactKeys(
    input,
    ["simulationTime", "spaceId", "regionIds"],
    detailLevel === "full" ? ["actorId", "targetId"] : [],
    path,
  );
  const actorId = optional(input, "actorId", string, path);
  const targetId = optional(input, "targetId", string, path);
  return freeze({
    simulationTime: nonNegativeInteger(input.simulationTime, `${path}.simulationTime`),
    spaceId: string(input.spaceId, `${path}.spaceId`),
    regionIds: array(input.regionIds, `${path}.regionIds`, string),
    ...(actorId === undefined ? {} : { actorId }),
    ...(targetId === undefined ? {} : { targetId }),
  });
}

/** Why an episode is salient: the versioned salience policy's score, threshold and reason. */
export interface EpisodeSalience {
  readonly policyVersion: string;
  readonly score: number;
  readonly threshold: number;
  readonly reason: string;
}

/** Where the remembered experience happened. */
export interface EpisodePlace {
  readonly spaceId: string;
  readonly regionIds: readonly string[];
}

/** The version-2 payload of `EpisodeRecorded`: an actor's attributed memory of one experience. */
export interface EpisodeRecordedPayload {
  readonly episodeId: string;
  readonly provenance: CognitiveProvenance;
  /** The episode's epistemic label. */
  readonly label: CognitiveEpistemicLabel;
  /** The actor's perceptions it rests on; each is a provenance source of kind `perception`. */
  readonly perceptionIds: readonly string[];
  /** The experienced journal event; a provenance source of kind `event`. */
  readonly sourceEventId: string;
  readonly sourceEventType: string;
  readonly salience: EpisodeSalience;
  readonly simulationTime: number;
  readonly place: EpisodePlace;
  /** The objects the episode asserts took part: the event's actor and target, as perceived. */
  readonly participants: readonly string[];
}

/** Decodes a version-2 `EpisodeRecorded` payload; any breach throws `ContractDecodeError`. */
export function decodeEpisodeRecorded(payload: unknown, path = "payload"): EpisodeRecordedPayload {
  const input = record(payload, path);
  exactKeys(
    input,
    [
      "episodeId",
      "provenance",
      "label",
      "perceptionIds",
      "sourceEventId",
      "sourceEventType",
      "salience",
      "simulationTime",
      "place",
      "participants",
    ],
    [],
    path,
  );
  const provenance = decodeCognitiveProvenance(input.provenance, `${path}.provenance`);
  const perceptionIds = array(input.perceptionIds, `${path}.perceptionIds`, string);
  if (perceptionIds.length === 0)
    throw new ContractDecodeError(`${path}.perceptionIds`, "expected a perception");
  const cites = (kind: CognitiveSource["kind"], id: string) =>
    provenance.sources.some((source) => source.kind === kind && source.id === id);
  perceptionIds.forEach((id, index) => {
    if (!cites("perception", id))
      throw new ContractDecodeError(
        `${path}.perceptionIds[${index}]`,
        "expected a perception provenance source",
      );
  });
  const sourceEventId = string(input.sourceEventId, `${path}.sourceEventId`);
  if (!cites("event", sourceEventId))
    throw new ContractDecodeError(`${path}.sourceEventId`, "expected an event provenance source");
  const salience = record(input.salience, `${path}.salience`);
  exactKeys(salience, ["policyVersion", "score", "threshold", "reason"], [], `${path}.salience`);
  const place = record(input.place, `${path}.place`);
  exactKeys(place, ["spaceId", "regionIds"], [], `${path}.place`);
  return freeze({
    episodeId: string(input.episodeId, `${path}.episodeId`),
    provenance,
    label: literal(input.label, COGNITIVE_EPISTEMIC_LABELS, `${path}.label`),
    perceptionIds,
    sourceEventId,
    sourceEventType: string(input.sourceEventType, `${path}.sourceEventType`),
    salience: freeze({
      policyVersion: string(salience.policyVersion, `${path}.salience.policyVersion`),
      score: nonNegativeInteger(salience.score, `${path}.salience.score`),
      threshold: nonNegativeInteger(salience.threshold, `${path}.salience.threshold`),
      reason: string(salience.reason, `${path}.salience.reason`),
    }),
    simulationTime: nonNegativeInteger(input.simulationTime, `${path}.simulationTime`),
    place: freeze({
      spaceId: string(place.spaceId, `${path}.place.spaceId`),
      regionIds: array(place.regionIds, `${path}.place.regionIds`, string),
    }),
    participants: array(input.participants, `${path}.participants`, string),
  });
}

export type CognitiveEventProblem = "cognitive-privacy-class" | "cognitive-provenance-missing";

/**
 * The first contract rule a cognitive event breaks, or `undefined`: its class must be
 * `private_cognition`, and its payload must carry the type's subject ID and decodable provenance
 * owned by `actorId`. A version-2 `PerceptionRecorded` or `EpisodeRecorded` must also decode as its
 * body.
 */
export function cognitiveEventProblem(event: {
  readonly type: CognitiveEventType;
  readonly privacyClass: string;
  readonly actorId?: string;
  readonly schemaVersion?: number;
  readonly payload: unknown;
}): CognitiveEventProblem | undefined {
  if (event.privacyClass !== COGNITIVE_PRIVACY_CLASS) return "cognitive-privacy-class";
  try {
    const payload = record(event.payload, "payload");
    string(payload[COGNITIVE_EVENT_SUBJECTS[event.type]], "payload.subject");
    const provenance = decodeCognitiveProvenance(payload.provenance);
    if (event.actorId !== undefined && provenance.ownerActorId !== event.actorId)
      return "cognitive-provenance-missing";
    if (
      event.type === "PerceptionRecorded" &&
      event.schemaVersion === PERCEPTION_RECORDED_SCHEMA_VERSION
    )
      decodePerceptionRecorded(payload);
    if (event.type === "EpisodeRecorded" && event.schemaVersion === EPISODE_RECORDED_SCHEMA_VERSION)
      decodeEpisodeRecorded(payload);
  } catch (error) {
    if (error instanceof ContractDecodeError) return "cognitive-provenance-missing";
    throw error;
  }
  return undefined;
}
