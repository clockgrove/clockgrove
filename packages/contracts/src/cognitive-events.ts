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

/** `PerceptionRecorded` is registered at version 2, with its body. */
export const PERCEPTION_RECORDED_SCHEMA_VERSION = 2;

/** `EpisodeRecorded` is registered at version 2, with its body. */
export const EPISODE_RECORDED_SCHEMA_VERSION = 2;

/** `BeliefRevised` is registered at version 2, with its body. */
export const BELIEF_REVISED_SCHEMA_VERSION = 2;

/** `RelationshipRevised` is registered at version 1, with its body (`docs/protocols/cognitive-events.md`). */
export const RELATIONSHIP_REVISED_SCHEMA_VERSION = 1;

/** `ConsolidationRecorded` is registered at version 1, with its body (`docs/protocols/consolidation.md`). */
export const CONSOLIDATION_RECORDED_SCHEMA_VERSION = 1;

/** The privacy class of every cognitive event. */
export const COGNITIVE_PRIVACY_CLASS = "private_cognition" satisfies PrivacyCategory;

/** Each cognitive event type and the member naming its subject, in UTF-16 order of type. */
export const COGNITIVE_EVENT_SUBJECTS = Object.freeze({
  BeliefRevised: "beliefId",
  ConsolidationRecorded: "consolidationId",
  EpisodeRecorded: "episodeId",
  EvidenceReferenced: "evidenceId",
  PerceptionRecorded: "perceptionId",
  RelationshipRevised: "relationshipId",
} as const);

export type CognitiveEventType = keyof typeof COGNITIVE_EVENT_SUBJECTS;

export const COGNITIVE_EVENT_TYPES: readonly CognitiveEventType[] = Object.freeze(
  Object.keys(COGNITIVE_EVENT_SUBJECTS) as CognitiveEventType[],
);

/** The schema version a cognitive event type is registered at. */
export function cognitiveEventSchemaVersion(type: CognitiveEventType): number {
  if (type === "PerceptionRecorded") return PERCEPTION_RECORDED_SCHEMA_VERSION;
  if (type === "EpisodeRecorded") return EPISODE_RECORDED_SCHEMA_VERSION;
  if (type === "BeliefRevised") return BELIEF_REVISED_SCHEMA_VERSION;
  if (type === "RelationshipRevised") return RELATIONSHIP_REVISED_SCHEMA_VERSION;
  if (type === "ConsolidationRecorded") return CONSOLIDATION_RECORDED_SCHEMA_VERSION;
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

export const BELIEF_RELATIONS = ["relieves-hunger", "relieves-thirst", "shelters"] as const;
export type BeliefRelation = (typeof BELIEF_RELATIONS)[number];

export const BELIEF_STATUSES = ["active", "weakened", "contradicted", "superseded"] as const;
export type BeliefStatus = (typeof BELIEF_STATUSES)[number];

export const BELIEF_EVIDENCE = ["supports", "contradicts"] as const;
export type BeliefEvidence = (typeof BELIEF_EVIDENCE)[number];

/** What a belief holds: `subject` stands in `relation` to `object`. */
export interface BeliefProposition {
  readonly subject: string;
  readonly relation: BeliefRelation;
  readonly object: string;
}

/** A belief ID: `belief:` and a lowercase SHA-256 hex digest. */
export const BELIEF_ID_PATTERN = /^belief:[0-9a-f]{64}$/;
/** A belief revision's event ID: `belief-revision:` and a lowercase SHA-256 hex digest. */
export const BELIEF_REVISION_ID_PATTERN = /^belief-revision:[0-9a-f]{64}$/;

/** The version-2 payload of `BeliefRevised`: one revision of an actor's belief. */
export interface BeliefRevisedPayload {
  /** `belief:` and the SHA-256 of the canonical `[worldId, actorId, proposition]`. */
  readonly beliefId: string;
  readonly provenance: CognitiveProvenance;
  readonly proposition: BeliefProposition;
  /** Basis points, 0 to 10000. */
  readonly confidence: number;
  readonly status: BeliefStatus;
  /**
   * From 1; the revision's event ID is `belief-revision:` and the SHA-256 of the canonical
   * `[beliefId, timelineId, revision]`.
   */
  readonly revision: number;
  /** `null` at revision 1, else the previous revision's event ID. */
  readonly previousRevisionId: string | null;
  /** The one episode that caused this revision. */
  readonly episodeId: string;
  readonly evidence: BeliefEvidence;
  readonly simulationTime: number;
}

/** Decodes a version-2 `BeliefRevised` payload; any breach throws `ContractDecodeError`. */
export function decodeBeliefRevised(payload: unknown, path = "payload"): BeliefRevisedPayload {
  const input = record(payload, path);
  exactKeys(
    input,
    [
      "beliefId",
      "provenance",
      "proposition",
      "confidence",
      "status",
      "revision",
      "previousRevisionId",
      "episodeId",
      "evidence",
      "simulationTime",
    ],
    [],
    path,
  );
  const beliefId = string(input.beliefId, `${path}.beliefId`);
  if (!BELIEF_ID_PATTERN.test(beliefId))
    throw new ContractDecodeError(`${path}.beliefId`, "expected a belief: ID");
  const proposition = record(input.proposition, `${path}.proposition`);
  exactKeys(proposition, ["subject", "relation", "object"], [], `${path}.proposition`);
  const confidence = nonNegativeInteger(input.confidence, `${path}.confidence`);
  if (confidence > 10000)
    throw new ContractDecodeError(`${path}.confidence`, "expected at most 10000 basis points");
  const revision = nonNegativeInteger(input.revision, `${path}.revision`);
  if (revision < 1) throw new ContractDecodeError(`${path}.revision`, "expected at least 1");
  const previousRevisionId = input.previousRevisionId;
  if (
    revision === 1
      ? previousRevisionId !== null
      : typeof previousRevisionId !== "string" ||
        !BELIEF_REVISION_ID_PATTERN.test(previousRevisionId)
  )
    throw new ContractDecodeError(
      `${path}.previousRevisionId`,
      revision === 1 ? "expected null" : "expected the previous revision's belief-revision: ID",
    );
  return freeze({
    beliefId,
    provenance: decodeCognitiveProvenance(input.provenance, `${path}.provenance`),
    proposition: freeze({
      subject: string(proposition.subject, `${path}.proposition.subject`),
      relation: literal(proposition.relation, BELIEF_RELATIONS, `${path}.proposition.relation`),
      object: string(proposition.object, `${path}.proposition.object`),
    }),
    confidence,
    status: literal(input.status, BELIEF_STATUSES, `${path}.status`),
    revision,
    previousRevisionId: previousRevisionId as string | null,
    episodeId: string(input.episodeId, `${path}.episodeId`),
    evidence: literal(input.evidence, BELIEF_EVIDENCE, `${path}.evidence`),
    simulationTime: nonNegativeInteger(input.simulationTime, `${path}.simulationTime`),
  });
}

/** The closed list of subjective relationship types; a new type is a contract change. */
export const RELATIONSHIP_TYPES = ["trust", "affection", "familiarity", "fear"] as const;
export type RelationshipType = (typeof RELATIONSHIP_TYPES)[number];

/** The kinds of experience the relationship policy reads as evidence. */
export const RELATIONSHIP_EVIDENCE_KINDS = ["presence", "harm"] as const;
export type RelationshipEvidenceKind = (typeof RELATIONSHIP_EVIDENCE_KINDS)[number];

/** Why a relationship was revised: an experience of the owner's, or time without one. */
export const RELATIONSHIP_CAUSES = ["evidence", "decay"] as const;
export type RelationshipCause = (typeof RELATIONSHIP_CAUSES)[number];

/** A relationship ID: `relationship:` and a lowercase SHA-256 hex digest. */
export const RELATIONSHIP_ID_PATTERN = /^relationship:[0-9a-f]{64}$/;
/** A relationship revision's event ID: `relationship-revision:` and a lowercase SHA-256 hex digest. */
export const RELATIONSHIP_REVISION_ID_PATTERN = /^relationship-revision:[0-9a-f]{64}$/;

/** The owner's own perception a revision rests on, and the perceived journal event. */
export interface RelationshipEvidenceCitation {
  readonly kind: RelationshipEvidenceKind;
  /** A provenance source of kind `perception`. */
  readonly perceptionId: string;
  /** A provenance source of kind `event`. */
  readonly sourceEventId: string;
}

/**
 * The version-1 payload of `RelationshipRevised`: one revision of one actor's subjective edge toward
 * another. It says nothing about the edge in the other direction.
 */
export interface RelationshipRevisedPayload {
  /** `relationship:` and the SHA-256 of the canonical `[worldId, fromActorId, toActorId, type]`. */
  readonly relationshipId: string;
  /** Owned by `fromActorId`. */
  readonly provenance: CognitiveProvenance;
  readonly fromActorId: string;
  /** Never `fromActorId`. */
  readonly toActorId: string;
  readonly type: RelationshipType;
  /** Basis points, 0 to 10000. */
  readonly magnitude: number;
  /**
   * From 1; the revision's event ID is `relationship-revision:` and the SHA-256 of the canonical
   * `[relationshipId, timelineId, revision]`.
   */
  readonly revision: number;
  /** `null` at revision 1, else the previous revision's event ID. */
  readonly previousRevisionId: string | null;
  /** Revision 1 is always `evidence`: decay never forms an edge. */
  readonly cause: RelationshipCause;
  /** The experience behind an `evidence` revision; `null` for `decay`. */
  readonly evidence: RelationshipEvidenceCitation | null;
  /** The time of the edge's latest evidence; equal to `simulationTime` for an `evidence` revision. */
  readonly reinforcedAt: number;
  readonly simulationTime: number;
}

/** Decodes a version-1 `RelationshipRevised` payload; any breach throws `ContractDecodeError`. */
export function decodeRelationshipRevised(
  payload: unknown,
  path = "payload",
): RelationshipRevisedPayload {
  const input = record(payload, path);
  exactKeys(
    input,
    [
      "relationshipId",
      "provenance",
      "fromActorId",
      "toActorId",
      "type",
      "magnitude",
      "revision",
      "previousRevisionId",
      "cause",
      "evidence",
      "reinforcedAt",
      "simulationTime",
    ],
    [],
    path,
  );
  const relationshipId = string(input.relationshipId, `${path}.relationshipId`);
  if (!RELATIONSHIP_ID_PATTERN.test(relationshipId))
    throw new ContractDecodeError(`${path}.relationshipId`, "expected a relationship: ID");
  const provenance = decodeCognitiveProvenance(input.provenance, `${path}.provenance`);
  const fromActorId = string(input.fromActorId, `${path}.fromActorId`);
  if (fromActorId !== provenance.ownerActorId)
    throw new ContractDecodeError(`${path}.fromActorId`, "expected the provenance owner");
  const toActorId = string(input.toActorId, `${path}.toActorId`);
  if (toActorId === fromActorId)
    throw new ContractDecodeError(`${path}.toActorId`, "expected another actor");
  const magnitude = nonNegativeInteger(input.magnitude, `${path}.magnitude`);
  if (magnitude > 10000)
    throw new ContractDecodeError(`${path}.magnitude`, "expected at most 10000 basis points");
  const revision = nonNegativeInteger(input.revision, `${path}.revision`);
  if (revision < 1) throw new ContractDecodeError(`${path}.revision`, "expected at least 1");
  const previousRevisionId = input.previousRevisionId;
  if (
    revision === 1
      ? previousRevisionId !== null
      : typeof previousRevisionId !== "string" ||
        !RELATIONSHIP_REVISION_ID_PATTERN.test(previousRevisionId)
  )
    throw new ContractDecodeError(
      `${path}.previousRevisionId`,
      revision === 1
        ? "expected null"
        : "expected the previous revision's relationship-revision: ID",
    );
  const cause = literal(input.cause, RELATIONSHIP_CAUSES, `${path}.cause`);
  if (revision === 1 && cause !== "evidence")
    throw new ContractDecodeError(`${path}.cause`, "expected evidence at revision 1");
  const simulationTime = nonNegativeInteger(input.simulationTime, `${path}.simulationTime`);
  const reinforcedAt = nonNegativeInteger(input.reinforcedAt, `${path}.reinforcedAt`);
  if (cause === "evidence" ? reinforcedAt !== simulationTime : reinforcedAt >= simulationTime)
    throw new ContractDecodeError(
      `${path}.reinforcedAt`,
      cause === "evidence" ? "expected the simulation time" : "expected an earlier time",
    );
  let evidence: RelationshipEvidenceCitation | null = null;
  if (cause === "decay") {
    if (input.evidence !== null) throw new ContractDecodeError(`${path}.evidence`, "expected null");
  } else {
    const cited = record(input.evidence, `${path}.evidence`);
    exactKeys(cited, ["kind", "perceptionId", "sourceEventId"], [], `${path}.evidence`);
    const cites = (kind: CognitiveSource["kind"], id: string) =>
      provenance.sources.some((source) => source.kind === kind && source.id === id);
    const perceptionId = string(cited.perceptionId, `${path}.evidence.perceptionId`);
    if (!cites("perception", perceptionId))
      throw new ContractDecodeError(
        `${path}.evidence.perceptionId`,
        "expected a perception provenance source",
      );
    const sourceEventId = string(cited.sourceEventId, `${path}.evidence.sourceEventId`);
    if (!cites("event", sourceEventId))
      throw new ContractDecodeError(
        `${path}.evidence.sourceEventId`,
        "expected an event provenance source",
      );
    evidence = freeze({
      kind: literal(cited.kind, RELATIONSHIP_EVIDENCE_KINDS, `${path}.evidence.kind`),
      perceptionId,
      sourceEventId,
    });
  }
  return freeze({
    relationshipId,
    provenance,
    fromActorId,
    toActorId,
    type: literal(input.type, RELATIONSHIP_TYPES, `${path}.type`),
    magnitude,
    revision,
    previousRevisionId: previousRevisionId as string | null,
    cause,
    evidence,
    reinforcedAt,
    simulationTime,
  });
}

/** A consolidation job's ID: `consolidation:` and a SHA-256 (`docs/protocols/consolidation.md`). */
export const CONSOLIDATION_ID_PATTERN = /^consolidation:[0-9a-f]{64}$/;

/** A manifest hash: `sha256:` and the SHA-256 of the manifest's canonical bytes. */
export const CONSOLIDATION_MANIFEST_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

/**
 * The version-1 payload of `ConsolidationRecorded`: one committed consolidation job of the actor, the
 * hash of the frozen manifest it read and the event IDs of the belief revisions it committed.
 */
export interface ConsolidationRecordedPayload {
  /** The job ID. */
  readonly consolidationId: string;
  readonly provenance: CognitiveProvenance;
  readonly manifestHash: string;
  /** The `BeliefRevised` event IDs committed with it, sorted, unique; may be empty. */
  readonly committedEventIds: readonly string[];
  readonly simulationTime: number;
}

/** Decodes a version-1 `ConsolidationRecorded` payload; any breach throws `ContractDecodeError`. */
export function decodeConsolidationRecorded(
  payload: unknown,
  path = "payload",
): ConsolidationRecordedPayload {
  const input = record(payload, path);
  exactKeys(
    input,
    ["consolidationId", "provenance", "manifestHash", "committedEventIds", "simulationTime"],
    [],
    path,
  );
  const consolidationId = string(input.consolidationId, `${path}.consolidationId`);
  if (!CONSOLIDATION_ID_PATTERN.test(consolidationId))
    throw new ContractDecodeError(`${path}.consolidationId`, "expected a consolidation: ID");
  const manifestHash = string(input.manifestHash, `${path}.manifestHash`);
  if (!CONSOLIDATION_MANIFEST_HASH_PATTERN.test(manifestHash))
    throw new ContractDecodeError(`${path}.manifestHash`, "expected a sha256: hash");
  const committedEventIds = array(
    input.committedEventIds,
    `${path}.committedEventIds`,
    (item, itemPath) => {
      const id = string(item, itemPath);
      if (!BELIEF_REVISION_ID_PATTERN.test(id))
        throw new ContractDecodeError(itemPath, "expected a belief-revision: ID");
      return id;
    },
  );
  committedEventIds.forEach((id, index) => {
    const before = committedEventIds[index - 1];
    if (before !== undefined && !(before < id))
      throw new ContractDecodeError(
        `${path}.committedEventIds[${index}]`,
        "expected unique IDs in sorted order",
      );
  });
  const provenance = decodeCognitiveProvenance(input.provenance, `${path}.provenance`);
  if (provenance.acquisition !== "consolidation")
    throw new ContractDecodeError(`${path}.provenance.acquisition`, "expected consolidation");
  return freeze({
    consolidationId,
    provenance,
    manifestHash,
    committedEventIds,
    simulationTime: nonNegativeInteger(input.simulationTime, `${path}.simulationTime`),
  });
}

export type CognitiveEventProblem =
  | "cognitive-privacy-class"
  | "cognitive-schema-version"
  | "cognitive-provenance-missing";

/**
 * The first contract rule a cognitive event breaks, or `undefined`: its class must be
 * `private_cognition`, its schema version must be the one its type is registered at
 * (`cognitiveEventSchemaVersion`), and its payload must carry the type's subject ID and decodable
 * provenance owned by `actorId`. A `PerceptionRecorded`, `EpisodeRecorded`, `BeliefRevised`,
 * `RelationshipRevised` or `ConsolidationRecorded` must also decode as its body.
 */
export function cognitiveEventProblem(event: {
  readonly type: CognitiveEventType;
  readonly privacyClass: string;
  readonly actorId?: string;
  readonly schemaVersion: number;
  readonly payload: unknown;
}): CognitiveEventProblem | undefined {
  if (event.privacyClass !== COGNITIVE_PRIVACY_CLASS) return "cognitive-privacy-class";
  if (event.schemaVersion !== cognitiveEventSchemaVersion(event.type))
    return "cognitive-schema-version";
  try {
    const payload = record(event.payload, "payload");
    string(payload[COGNITIVE_EVENT_SUBJECTS[event.type]], "payload.subject");
    const provenance = decodeCognitiveProvenance(payload.provenance);
    if (event.actorId !== undefined && provenance.ownerActorId !== event.actorId)
      return "cognitive-provenance-missing";
    if (event.type === "PerceptionRecorded") decodePerceptionRecorded(payload);
    if (event.type === "EpisodeRecorded") decodeEpisodeRecorded(payload);
    if (event.type === "BeliefRevised") decodeBeliefRevised(payload);
    if (event.type === "RelationshipRevised") decodeRelationshipRevised(payload);
    if (event.type === "ConsolidationRecorded") decodeConsolidationRecorded(payload);
  } catch (error) {
    if (error instanceof ContractDecodeError) return "cognitive-provenance-missing";
    throw error;
  }
  return undefined;
}
