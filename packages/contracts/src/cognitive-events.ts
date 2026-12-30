import {
  type BelievedDeed,
  DEED_ID_PATTERN,
  DEED_KINDS,
  type DeedKind,
  decodeBelievedDeed,
  isDeedKind,
} from "./deeds.js";
import {
  BELIEF_RELATIONS,
  type BeliefGuess,
  type BeliefRelation,
  decodeBeliefGuess,
} from "./guesses.js";
import type { EventId } from "./ids.js";
import type { PrivacyCategory } from "./privacy.js";
import { decodeSoundCue, type SoundCue } from "./reply-sources.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  freeze,
  integer,
  literal,
  nonNegativeInteger,
  optional,
  record,
  string,
} from "./validation.js";
import type { WaterReading } from "./water-reading.js";

export type { WaterReading } from "./water-reading.js";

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

/** `EpisodeAccessibilityChanged` is registered at version 1. */
export const EPISODE_ACCESSIBILITY_CHANGED_SCHEMA_VERSION = 1;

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
  EpisodeAccessibilityChanged: "episodeId",
  EpisodeRecorded: "episodeId",
  EvidenceReferenced: "evidenceId",
  FieldGuideShareRevoked: "shareId",
  FieldGuideShared: "shareId",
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
  if (type === "EpisodeAccessibilityChanged") return EPISODE_ACCESSIBILITY_CHANGED_SCHEMA_VERSION;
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

const injurySources = new Set<unknown>([
  "visitor.use",
  "visitor.mobility",
  "resident.stepped",
  "resident.dropped",
  "resident.took",
]);

/** What the actor perceived of the event; present unless the detail level is `none`. */
export interface PerceivedEvent {
  readonly injury?: "blow" | "fall" | "collapse";
  readonly releasedWays?: readonly string[];
  readonly wayHelp?: readonly {
    readonly exit: string;
    readonly help: "steady" | "hold-open" | "leg-up";
    readonly beneficiary: string;
    readonly state: "helping" | "ended";
  }[];
  readonly handling?: {
    readonly act: (typeof HANDLING_ACTS)[number];
    readonly name?: string;
    readonly thing?: string;
    readonly tool?: string;
    readonly container?: string;
    readonly recipient?: string;
  };
  readonly passage?: {
    readonly direction: "arrival" | "departure";
    readonly way?: string;
    readonly name?: string;
  };
  readonly lightActor?: "resident";
  readonly lightAction?: "light" | "put out" | "cover" | "run low" | "go out";
  readonly standingSound?: string;
  readonly sound?: SoundCue;
  readonly waterLevels?: readonly WaterReading[];
  readonly dangerWarning?: string;
  readonly elementCues?: readonly ElementCue[];
  readonly simulationTime: number;
  readonly spaceId: string;
  readonly regionIds: readonly string[];
  /** Only at `full` detail, and only when the event has one. */
  readonly actorId?: string;
  readonly targetId?: string;
  /** Everyone who did it, when it was one act of several, by the id each is known by. */
  readonly actorIds?: readonly string[];
  /** Only at `reduced` detail: whose sound it was, when the actor knows that sound. */
  readonly recognizedId?: string;
}

const ELEMENT_CUES = ["firelight", "smoke", "crackling", "floodwater", "splashing"] as const;
export type ElementCue = (typeof ELEMENT_CUES)[number];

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
  if (
    perceived?.dangerWarning !== undefined &&
    (input.modality !== "system" ||
      input.sourceEventType !== "wellbeing.integrated" ||
      input.reasonCode !== "direct-target")
  )
    throw new ContractDecodeError(path, "expected a direct place danger warning");
  if (
    perceived?.standingSound !== undefined &&
    (input.modality !== "sound" || input.sourceEventType !== "visitor.hearing")
  )
    throw new ContractDecodeError(path, "expected a standing sound hearing");
  if (
    perceived?.handling &&
    ((input.modality !== "sight" &&
      !(
        input.modality === "sound" &&
        ((input.sourceEventType === "visitor.use" && detailLevel === "full") ||
          (hiddenExchange(perceived.handling.act) && detailLevel === "reduced"))
      )) ||
      !isHandlingSource(perceived.handling.act, input.sourceEventType))
  )
    throw new ContractDecodeError(path, "expected witnessed handling");
  if (
    perceived?.passage &&
    (input.sourceEventType !== "VisitorTransition" ||
      (input.modality !== "sight" && input.modality !== "sound") ||
      (input.modality === "sound" &&
        (perceived.passage.name !== undefined || perceived.actorId !== undefined)))
  )
    throw new ContractDecodeError(path, "expected a witnessed visitor passage");
  if (
    perceived?.lightAction &&
    (input.modality !== "sight" ||
      input.sourceEventType !== "visitor.sense" ||
      !perceived.targetId ||
      (perceived.actorId !== undefined &&
        (perceived.lightAction === "run low" || perceived.lightAction === "go out")))
  )
    throw new ContractDecodeError(path, "expected a witnessed light change");
  if (perceived?.lightActor && (!perceived.actorId || !perceived.lightAction))
    throw new ContractDecodeError(path, "expected a witnessed resident light action");
  if (
    perceived?.injury &&
    (input.modality !== "sight" ||
      !perceived.actorId ||
      !perceived.targetId ||
      !injurySources.has(input.sourceEventType))
  )
    throw new ContractDecodeError(path, "expected a witnessed injury");
  if (
    perceived?.releasedWays &&
    (input.sourceEventType !== "way.released" ||
      input.modality !== "sight" ||
      !perceived.actorId ||
      !perceived.releasedWays.length)
  )
    throw new ContractDecodeError(path, "expected a visible way release");
  if (perceived?.sound && input.modality !== "sound")
    throw new ContractDecodeError(path, "only hearing carries a sound");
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

const FASTENING = [
  "fastened",
  "unfastened",
  "forced open",
  "tried to force",
  "barred",
  "tipped",
] as const;
const TOOL_USE = ["used", "struck", "mended"] as const;
const CONTACT = ["poured onto", "held to", "tried and failed"] as const;
const WITH_TOOL: readonly string[] = [...FASTENING, ...TOOL_USE, ...CONTACT, "braced"];
function hiddenExchange(act: string) {
  return act === "showed" || act === "passed";
}
const HANDLING_ACTS = [
  "brought out",
  "showed",
  "passed",
  "picked up",
  "dropped",
  "put into",
  "took out of",
  "gave",
  "braced",
  "offered",
  "called back",
  ...CONTACT,
  ...TOOL_USE,
  ...FASTENING,
] as const;

function isHandlingSource(act: (typeof HANDLING_ACTS)[number], source: unknown) {
  if (act === "brought out") return source === "visitor.brought";
  if (hiddenExchange(act)) return source === "visitor.commons";
  // Placing a held bar commits a drop. A loose bar commits a fastening.
  if (act === "barred" && source === "visitor.mobility") return true;
  if (FASTENING.some((value) => value === act)) return source === "visitor.fastening";
  if (TOOL_USE.some((value) => value === act)) return source === "visitor.use";
  if (act === "called back" || act === "offered" || CONTACT.some((value) => value === act))
    return source === "visitor.commons";
  return source === "visitor.mobility";
}

function decodeHandling(value: unknown, parent: string, reduced: boolean) {
  const path = `${parent}.handling`;
  const input = record(value, path);
  const act = literal(input.act, HANDLING_ACTS, `${path}.act`);
  if (reduced) {
    exactKeys(input, ["act"], [], path);
    return freeze({ act });
  }
  const container = act === "put into" || act === "took out of";
  const recipient = act === "gave" || act === "offered" || hiddenExchange(act);
  exactKeys(
    input,
    ["act", "name", "thing", ...(container ? ["container"] : recipient ? ["recipient"] : [])],
    WITH_TOOL.includes(act) ? ["tool"] : [],
    path,
  );
  return freeze({
    act,
    ...(input.tool !== undefined && { tool: string(input.tool, `${path}.tool`) }),
    name: string(input.name, `${path}.name`),
    thing: hiddenExchange(act)
      ? literal(input.thing, ["something hidden"], `${path}.thing`)
      : string(input.thing, `${path}.thing`),
    ...(container && { container: string(input.container, `${path}.container`) }),
    ...(recipient && { recipient: string(input.recipient, `${path}.recipient`) }),
  });
}

function decodePassage(value: unknown, parent: string) {
  const path = `${parent}.passage`;
  const input = record(value, path);
  exactKeys(input, ["direction"], ["way", "name"], path);
  return freeze({
    direction: literal(input.direction, ["arrival", "departure"] as const, `${path}.direction`),
    ...(input.way !== undefined && { way: string(input.way, `${path}.way`) }),
    ...(input.name !== undefined && { name: string(input.name, `${path}.name`) }),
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
    detailLevel === "full"
      ? [
          "actorId",
          "actorIds",
          "targetId",
          "injury",
          "wayHelp",
          "releasedWays",
          "handling",
          "passage",
          "lightAction",
          "lightActor",
          "dangerWarning",
          "elementCues",
          "waterLevels",
          "sound",
          "standingSound",
        ]
      : ["recognizedId", "sound", "standingSound", "handling"],
    path,
  );
  const actorId = optional(input, "actorId", string, path);
  const actorIds =
    input.actorIds === undefined ? undefined : array(input.actorIds, `${path}.actorIds`, string);
  const targetId = optional(input, "targetId", string, path);
  const waterLevels =
    input.waterLevels === undefined
      ? undefined
      : array(input.waterLevels, `${path}.waterLevels`, (item, at) => {
          const reading = record(item, at);
          exactKeys(reading, ["level", "description"], [], at);
          return freeze({
            level: nonNegativeInteger(reading.level, `${at}.level`),
            description: string(reading.description, `${at}.description`),
          });
        });
  const elementCues =
    input.elementCues === undefined
      ? undefined
      : array(input.elementCues, `${path}.elementCues`, (item, at) =>
          literal(item, ELEMENT_CUES, at),
        );
  const recognizedId = optional(input, "recognizedId", string, path);
  return freeze({
    simulationTime: nonNegativeInteger(input.simulationTime, `${path}.simulationTime`),
    spaceId: string(input.spaceId, `${path}.spaceId`),
    ...(input.injury === undefined
      ? {}
      : { injury: literal(input.injury, ["blow", "fall", "collapse"] as const, `${path}.injury`) }),
    ...(input.releasedWays === undefined
      ? {}
      : { releasedWays: array(input.releasedWays, `${path}.releasedWays`, string) }),
    ...(input.wayHelp === undefined
      ? {}
      : {
          wayHelp: array(input.wayHelp, `${path}.wayHelp`, (value, at) => {
            const item = record(value, at);
            exactKeys(item, ["exit", "help", "beneficiary", "state"], [], at);
            return freeze({
              exit: string(item.exit, `${at}.exit`),
              beneficiary: string(item.beneficiary, `${at}.beneficiary`),
              help: literal(item.help, ["steady", "hold-open", "leg-up"] as const, `${at}.help`),
              state: literal(item.state, ["helping", "ended"] as const, `${at}.state`),
            });
          }),
        }),
    ...(input.handling !== undefined && {
      handling: decodeHandling(input.handling, path, detailLevel === "reduced"),
    }),
    ...(input.passage === undefined ? {} : { passage: decodePassage(input.passage, path) }),
    ...(input.lightActor === undefined
      ? {}
      : { lightActor: literal(input.lightActor, ["resident"] as const, `${path}.lightActor`) }),
    ...(input.lightAction === undefined
      ? {}
      : {
          lightAction: literal(
            input.lightAction,
            ["light", "put out", "cover", "run low", "go out"] as const,
            `${path}.lightAction`,
          ),
        }),
    ...(input.standingSound === undefined
      ? {}
      : { standingSound: string(input.standingSound, `${path}.standingSound`) }),
    ...(input.sound === undefined ? {} : { sound: decodeSoundCue(input.sound, path) }),
    regionIds: array(input.regionIds, `${path}.regionIds`, string),
    ...(actorId === undefined ? {} : { actorId }),
    ...(actorIds === undefined ? {} : { actorIds }),
    ...(targetId === undefined ? {} : { targetId }),
    ...(waterLevels && { waterLevels }),
    ...(input.dangerWarning !== undefined && {
      dangerWarning: string(input.dangerWarning, path + ".dangerWarning"),
    }),
    ...(elementCues && { elementCues }),
    ...(recognizedId === undefined ? {} : { recognizedId }),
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
  readonly guide?: Readonly<{ documentId: string; version: number; grantEventId: string }>;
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
    ["guide"],
    path,
  );
  const guide = input.guide === undefined ? undefined : record(input.guide, `${path}.guide`);
  if (guide !== undefined)
    exactKeys(guide, ["documentId", "version", "grantEventId"], [], `${path}.guide`);
  if (guide !== undefined && nonNegativeInteger(guide.version, `${path}.guide.version`) < 1)
    throw new ContractDecodeError(`${path}.guide.version`, "expected positive version");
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
    ...(guide === undefined
      ? {}
      : {
          guide: freeze({
            documentId: string(guide.documentId, `${path}.guide.documentId`),
            version: nonNegativeInteger(guide.version, `${path}.guide.version`),
            grantEventId: string(guide.grantEventId, `${path}.guide.grantEventId`),
          }),
        }),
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

export const BELIEF_STATUSES = [
  "active",
  "weakened",
  "contradicted",
  "superseded",
  "consolidated",
] as const;
export type BeliefStatus = (typeof BELIEF_STATUSES)[number];

export const BELIEF_EVIDENCE = ["supports", "contradicts"] as const;
export type BeliefEvidence = (typeof BELIEF_EVIDENCE)[number];

/**
 * What a belief holds: `subject` stands in `relation` to `object`. For `is-at` the object is the
 * place, or whoever holds the subject; for every other relation it is the believer. A belief about a
 * deed has the deed's ID as its subject and the kind of deed as its relation.
 */
export interface BeliefProposition {
  readonly subject: string;
  readonly relation: BeliefRelation | DeedKind | "plan";
  readonly object: string;
}

/** A report about a particular appointment, in simulation milliseconds. */
export interface PlanClaim {
  readonly who: string;
  readonly what: string;
  readonly placeId: string;
  readonly at: number;
  readonly status: "planned" | "cancelled" | "happened" | "missed";
}

function planText(value: unknown, path: string): string {
  const text = string(value, path);
  if (text.length > 512 || text.trim() !== text || text.includes("\0") || !text.isWellFormed())
    throw new ContractDecodeError(path, "expected trimmed text of at most 512 characters");
  return text;
}

/** A teller supplies the claim alone. The listener records the teller separately. */
export function decodePlanClaim(value: unknown, path = "plan"): PlanClaim {
  const input = record(value, path);
  exactKeys(input, ["who", "what", "placeId", "at", "status"], [], path);
  return freeze({
    who: planText(input.who, `${path}.who`),
    what: planText(input.what, `${path}.what`),
    placeId: planText(input.placeId, `${path}.placeId`),
    at: nonNegativeInteger(input.at, `${path}.at`),
    status: literal(input.status, ["planned", "cancelled", "happened", "missed"], `${path}.status`),
  });
}

function decodeBelievedPlan(value: unknown, path: string) {
  const { tellerId, ...claim } = record(value, path);
  return freeze({
    ...decodePlanClaim(claim, path),
    tellerId: planText(tellerId, `${path}.tellerId`),
  });
}

/** A belief ID: `belief:` and a lowercase SHA-256 hex digest. */
export const BELIEF_ID_PATTERN = /^belief:[0-9a-f]{64}$/;
/** A belief revision's event ID: `belief-revision:` and a lowercase SHA-256 hex digest. */
export const BELIEF_REVISION_ID_PATTERN = /^belief-revision:[0-9a-f]{64}$/;

/** The immutable revision span summarized by one consolidated belief head. */
export interface BeliefRevisionSummary {
  readonly count: number;
  readonly firstRevisionId: string;
  readonly lastRevisionId: string;
  /** Last confidence minus first confidence, in basis points. */
  readonly netConfidenceChange: number;
  /** Unique event IDs in revision order, including both endpoints. */
  readonly revisionIds: readonly string[];
}

/** When, by which event of the journal, and how its holder last learned what a belief rests on. */
export interface BeliefLastEvidence {
  readonly simulationTime: number;
  readonly revision: number;
  readonly epistemic: CognitiveEpistemicLabel;
}

/** The version-2 payload of `BeliefRevised`: one revision of an actor's belief. */
export interface BeliefRevisedPayload {
  /** `belief:` and the SHA-256 of the canonical `[worldId, actorId, proposition]`. */
  readonly beliefId: string;
  readonly provenance: CognitiveProvenance;
  readonly proposition: BeliefProposition;
  /** What is believed of the deed; present exactly when the relation is a kind of deed. */
  readonly deed?: BelievedDeed;
  readonly plan?: PlanClaim & { readonly tellerId: string };
  /** How its holder guessed it; present exactly while nobody told or showed it so. */
  readonly guess?: BeliefGuess;
  /** Basis points, 0 to 10000. For a deed, how sure its holder is that it happened. */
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
  /** Maintenance retains a contradicted head in the separate contradicted decision input. */
  readonly evidenceStatus?: "contradicted";
  /** Only on a revision consolidation made: the evidence it upholds, which its own time is not. */
  readonly lastEvidence?: BeliefLastEvidence;
  /** Present for a deterministic maintenance revision. */
  readonly consolidationId?: string;
  /** Present exactly when status is consolidated; earlier rows remain readable. */
  readonly revisionSummary?: BeliefRevisionSummary;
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
    [
      "consolidationId",
      "revisionSummary",
      "evidenceStatus",
      "deed",
      "plan",
      "guess",
      "lastEvidence",
    ],
    path,
  );
  const beliefId = string(input.beliefId, `${path}.beliefId`);
  if (!BELIEF_ID_PATTERN.test(beliefId))
    throw new ContractDecodeError(`${path}.beliefId`, "expected a belief: ID");
  const proposition = record(input.proposition, `${path}.proposition`);
  exactKeys(proposition, ["subject", "relation", "object"], [], `${path}.proposition`);
  const subject = string(proposition.subject, `${path}.proposition.subject`);
  const relation = literal(
    proposition.relation,
    [...BELIEF_RELATIONS, ...DEED_KINDS, "plan"],
    `${path}.proposition.relation`,
  );
  const plan = optional(input, "plan", decodeBelievedPlan, path);
  if ((relation === "plan") !== (plan !== undefined))
    throw new ContractDecodeError(`${path}.plan`, "required exactly for a plan");
  if (plan !== undefined && !/^plan:[0-9a-f]{64}$/.test(subject))
    throw new ContractDecodeError(`${path}.proposition.subject`, "expected a plan: ID");
  const deed = optional(input, "deed", decodeBelievedDeed, path);
  if (isDeedKind(relation) !== (deed !== undefined))
    throw new ContractDecodeError(`${path}.deed`, "required exactly for a belief about a deed");
  if (deed !== undefined && !DEED_ID_PATTERN.test(subject))
    throw new ContractDecodeError(`${path}.proposition.subject`, "expected a deed: ID");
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
  const status = literal(input.status, BELIEF_STATUSES, `${path}.status`);
  const provenance = decodeCognitiveProvenance(input.provenance, `${path}.provenance`);
  const consolidationId = optional(input, "consolidationId", consolidationIdValue, path);
  if (
    plan &&
    (proposition.object !== provenance.ownerActorId ||
      (consolidationId === undefined &&
        (provenance.acquisition !== "testimony" || provenance.epistemic !== "hearsay")))
  )
    throw new ContractDecodeError(`${path}.plan`, "expected the listener's testimony belief");
  const guess = optional(input, "guess", decodeBeliefGuess, path);
  // Maintenance carries a guess on under its own provenance.
  if (
    consolidationId === undefined &&
    (provenance.acquisition === "inference") !== (guess !== undefined)
  )
    throw new ContractDecodeError(`${path}.guess`, "required exactly for an inferred belief");
  if (
    guess !== undefined &&
    (deed !== undefined || plan !== undefined || provenance.epistemic !== "inferred")
  )
    throw new ContractDecodeError(`${path}.guess`, "expected an inferred belief of no deed");
  const lastEvidence = optional(input, "lastEvidence", decodeBeliefLastEvidence, path);
  if (lastEvidence !== undefined && provenance.acquisition !== "consolidation")
    throw new ContractDecodeError(`${path}.lastEvidence`, "expected a consolidation revision");
  const evidenceStatus = optional(
    input,
    "evidenceStatus",
    (value, at) => literal(value, ["contradicted"] as const, at),
    path,
  );
  if (
    evidenceStatus !== undefined &&
    (consolidationId === undefined ||
      (status !== "weakened" && status !== "consolidated") ||
      input.evidence !== "contradicts")
  )
    throw new ContractDecodeError(
      `${path}.evidenceStatus`,
      "expected maintenance of a contradicted belief",
    );
  const revisionSummary = optional(input, "revisionSummary", decodeBeliefRevisionSummary, path);
  if ((status === "consolidated") !== (revisionSummary !== undefined))
    throw new ContractDecodeError(
      `${path}.revisionSummary`,
      "required exactly for consolidated status",
    );
  if (status === "consolidated" && consolidationId === undefined)
    throw new ContractDecodeError(`${path}.consolidationId`, "required for consolidated status");
  if (
    revisionSummary !== undefined &&
    (revisionSummary.count >= revision || revisionSummary.lastRevisionId !== previousRevisionId)
  )
    throw new ContractDecodeError(
      `${path}.revisionSummary`,
      "span must end at the previous revision and contain only earlier revisions",
    );
  if (consolidationId !== undefined) {
    maintenanceProvenance(provenance, consolidationId, path);
    for (const id of revisionSummary?.revisionIds ?? [])
      if (!provenance.sources.some((source) => source.kind === "event" && source.id === id))
        throw new ContractDecodeError(
          `${path}.provenance.sources`,
          "must cite every summarized revision",
        );
  }
  return freeze({
    beliefId,
    provenance,
    proposition: freeze({
      subject,
      relation,
      object: string(proposition.object, `${path}.proposition.object`),
    }),
    ...(deed === undefined ? {} : { deed }),
    ...(plan === undefined ? {} : { plan }),
    ...(guess === undefined ? {} : { guess }),
    confidence,
    status,
    revision,
    previousRevisionId: previousRevisionId as string | null,
    episodeId: string(input.episodeId, `${path}.episodeId`),
    evidence: literal(input.evidence, BELIEF_EVIDENCE, `${path}.evidence`),
    ...(lastEvidence === undefined ? {} : { lastEvidence }),
    ...(consolidationId === undefined ? {} : { consolidationId }),
    ...(revisionSummary === undefined ? {} : { revisionSummary }),
    ...(evidenceStatus === undefined ? {} : { evidenceStatus }),
    simulationTime: nonNegativeInteger(input.simulationTime, `${path}.simulationTime`),
  });
}

function decodeBeliefLastEvidence(value: unknown, path: string): BeliefLastEvidence {
  const input = record(value, path);
  exactKeys(input, ["simulationTime", "revision", "epistemic"], [], path);
  return freeze({
    simulationTime: nonNegativeInteger(input.simulationTime, `${path}.simulationTime`),
    revision: nonNegativeInteger(input.revision, `${path}.revision`),
    epistemic: literal(input.epistemic, COGNITIVE_EPISTEMIC_LABELS, `${path}.epistemic`),
  });
}

/** The closed list of subjective relationship types; a new type is a contract change. */
export const RELATIONSHIP_TYPES = ["trust", "affection", "familiarity", "fear"] as const;
export type RelationshipType = (typeof RELATIONSHIP_TYPES)[number];

/** The kinds of experience the relationship policy reads as evidence. */
export const RELATIONSHIP_EVIDENCE_KINDS = ["presence", "harm"] as const;
export type RelationshipEvidenceKind = (typeof RELATIONSHIP_EVIDENCE_KINDS)[number];

/** Why a relationship was revised: an experience of the owner's, or time without one. */
export const RELATIONSHIP_CAUSES = ["evidence", "decay", "death", "owner-death"] as const;
export type RelationshipCause = (typeof RELATIONSHIP_CAUSES)[number];

/** A relationship ID: `relationship:` and a lowercase SHA-256 hex digest. */
export const RELATIONSHIP_ID_PATTERN = /^relationship:[0-9a-f]{64}$/;
/** A relationship revision's event ID: `relationship-revision:` and a lowercase SHA-256 hex digest. */
export const RELATIONSHIP_REVISION_ID_PATTERN = /^relationship-revision:[0-9a-f]{64}$/;

/** The owner's own perception a revision rests on, and the perceived journal event. */
export interface RelationshipEvidenceCitation {
  readonly kind: RelationshipEvidenceKind | "death";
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
  /** The experience behind evidence or observed death; null for decay or owner death. */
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
  if (
    cause === "evidence"
      ? reinforcedAt !== simulationTime
      : cause === "decay"
        ? reinforcedAt >= simulationTime
        : reinforcedAt > simulationTime
  )
    throw new ContractDecodeError(
      `${path}.reinforcedAt`,
      cause === "evidence" ? "expected the simulation time" : "expected an earlier time",
    );
  let evidence: RelationshipEvidenceCitation | null = null;
  if (cause === "decay" || cause === "owner-death") {
    if (
      cause === "owner-death" &&
      (provenance.sources.length !== 1 ||
        provenance.sources[0]?.kind !== "event" ||
        provenance.acquisition !== "consolidation")
    )
      throw new ContractDecodeError(
        `${path}.provenance`,
        "expected consolidation from the canonical death event alone",
      );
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
      kind: literal(
        cited.kind,
        cause === "death" ? (["death"] as const) : RELATIONSHIP_EVIDENCE_KINDS,
        `${path}.evidence.kind`,
      ),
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

function consolidationIdValue(value: unknown, path: string): string {
  const id = string(value, path);
  if (!CONSOLIDATION_ID_PATTERN.test(id))
    throw new ContractDecodeError(path, "expected a consolidation: ID");
  return id;
}

function maintenanceProvenance(
  provenance: CognitiveProvenance,
  consolidationId: string,
  path: string,
): void {
  if (provenance.acquisition !== "consolidation" || provenance.epistemic !== "inferred")
    throw new ContractDecodeError(
      `${path}.provenance`,
      "expected consolidation/inferred provenance",
    );
  if (
    !provenance.sources.some((source) => source.kind === "event" && source.id === consolidationId)
  )
    throw new ContractDecodeError(`${path}.provenance.sources`, "must cite the consolidation");
}

function decodeBeliefRevisionSummary(value: unknown, path: string): BeliefRevisionSummary {
  const input = record(value, path);
  exactKeys(
    input,
    ["count", "firstRevisionId", "lastRevisionId", "netConfidenceChange", "revisionIds"],
    [],
    path,
  );
  const revisionId = (value: unknown, itemPath: string): string => {
    const id = string(value, itemPath);
    if (!BELIEF_REVISION_ID_PATTERN.test(id))
      throw new ContractDecodeError(itemPath, "expected a belief-revision: ID");
    return id;
  };
  const revisionIds = array(input.revisionIds, `${path}.revisionIds`, revisionId);
  const count = nonNegativeInteger(input.count, `${path}.count`);
  if (count < 1 || count !== revisionIds.length || new Set(revisionIds).size !== count)
    throw new ContractDecodeError(`${path}.revisionIds`, "expected count unique revision IDs");
  const firstRevisionId = revisionId(input.firstRevisionId, `${path}.firstRevisionId`);
  const lastRevisionId = revisionId(input.lastRevisionId, `${path}.lastRevisionId`);
  if (firstRevisionId !== revisionIds[0] || lastRevisionId !== revisionIds.at(-1))
    throw new ContractDecodeError(path, "span endpoints must match revisionIds");
  const netConfidenceChange = integer(input.netConfidenceChange, `${path}.netConfidenceChange`);
  if (netConfidenceChange < -10000 || netConfidenceChange > 10000)
    throw new ContractDecodeError(
      `${path}.netConfidenceChange`,
      "expected basis points from -10000 to 10000",
    );
  return freeze({ count, firstRevisionId, lastRevisionId, netConfidenceChange, revisionIds });
}

/** Append-only access change; the cited episode and its evidence are never rewritten. */
export interface EpisodeAccessibilityChangedPayload {
  readonly episodeId: string;
  readonly accessibility: "inaccessible";
  readonly consolidationId: string;
  readonly provenance: CognitiveProvenance;
  readonly simulationTime: number;
}

/** Decodes the version-1 accessibility body; absence of an event means the episode is accessible. */
export function decodeEpisodeAccessibilityChanged(
  payload: unknown,
  path = "payload",
): EpisodeAccessibilityChangedPayload {
  const input = record(payload, path);
  exactKeys(
    input,
    ["episodeId", "accessibility", "consolidationId", "provenance", "simulationTime"],
    [],
    path,
  );
  const provenance = decodeCognitiveProvenance(input.provenance, `${path}.provenance`);
  const consolidationId = consolidationIdValue(input.consolidationId, `${path}.consolidationId`);
  maintenanceProvenance(provenance, consolidationId, path);
  return freeze({
    episodeId: string(input.episodeId, `${path}.episodeId`),
    accessibility: literal(input.accessibility, ["inaccessible"], `${path}.accessibility`),
    consolidationId,
    provenance,
    simulationTime: nonNegativeInteger(input.simulationTime, `${path}.simulationTime`),
  });
}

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
      if (!BELIEF_REVISION_ID_PATTERN.test(id) && !/^accessibility:[0-9a-f]{64}$/.test(id))
        throw new ContractDecodeError(itemPath, "expected a belief-revision: or accessibility: ID");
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

/** Issue 556: one share names at most 64 recipients in a declared, bounded audience. */
export const MAX_FIELD_GUIDE_RECIPIENTS = 64;

/** The version-1 attributed grant of one immutable field-guide edition. */
export interface FieldGuideSharedPayload {
  readonly shareId: string;
  readonly documentId: string;
  readonly version: number;
  readonly audienceActorIds: readonly string[];
  readonly recipientActorIds: readonly string[];
  readonly provenance: CognitiveProvenance;
}

/** The version-1 withdrawal of future reads; previously acquired beliefs remain. */
export interface FieldGuideShareRevokedPayload {
  readonly shareId: string;
  readonly provenance: CognitiveProvenance;
}

function guideActorIds(value: unknown, path: string): readonly string[] {
  const ids = array(value, path, string);
  if (
    ids.length === 0 ||
    ids.length > MAX_FIELD_GUIDE_RECIPIENTS ||
    new Set(ids).size !== ids.length
  )
    throw new ContractDecodeError(path, "expected 1–64 distinct actor IDs");
  return ids;
}

/** Decodes an exact-version share and refuses recipients outside its declared audience. */
export function decodeFieldGuideShared(
  payload: unknown,
  path = "payload",
): FieldGuideSharedPayload {
  const input = record(payload, path);
  exactKeys(
    input,
    ["shareId", "documentId", "version", "audienceActorIds", "recipientActorIds", "provenance"],
    [],
    path,
  );
  const audienceActorIds = guideActorIds(input.audienceActorIds, `${path}.audienceActorIds`);
  const recipientActorIds = guideActorIds(input.recipientActorIds, `${path}.recipientActorIds`);
  if (recipientActorIds.some((id) => !audienceActorIds.includes(id)))
    throw new ContractDecodeError(
      `${path}.recipientActorIds`,
      "recipient outside declared audience",
    );
  const version = integer(input.version, `${path}.version`);
  if (version < 1)
    throw new ContractDecodeError(`${path}.version`, "expected a positive exact version");
  return freeze({
    shareId: string(input.shareId, `${path}.shareId`),
    documentId: string(input.documentId, `${path}.documentId`),
    version,
    audienceActorIds,
    recipientActorIds,
    provenance: decodeCognitiveProvenance(input.provenance, `${path}.provenance`),
  });
}

/** Decodes a withdrawal without replacing the retained share or its testimony provenance. */
export function decodeFieldGuideShareRevoked(
  payload: unknown,
  path = "payload",
): FieldGuideShareRevokedPayload {
  const input = record(payload, path);
  exactKeys(input, ["shareId", "provenance"], [], path);
  return freeze({
    shareId: string(input.shareId, `${path}.shareId`),
    provenance: decodeCognitiveProvenance(input.provenance, `${path}.provenance`),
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
 * `RelationshipRevised`, `ConsolidationRecorded`, `FieldGuideShared` or `FieldGuideShareRevoked`
 * must also decode as its body.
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
    if (event.type === "EpisodeAccessibilityChanged") decodeEpisodeAccessibilityChanged(payload);
    if (event.type === "BeliefRevised") decodeBeliefRevised(payload);
    if (event.type === "RelationshipRevised") decodeRelationshipRevised(payload);
    if (event.type === "ConsolidationRecorded") decodeConsolidationRecorded(payload);
    if (event.type === "FieldGuideShared") decodeFieldGuideShared(payload);
    if (event.type === "FieldGuideShareRevoked") decodeFieldGuideShareRevoked(payload);
  } catch (error) {
    if (error instanceof ContractDecodeError) return "cognitive-provenance-missing";
    throw error;
  }
  return undefined;
}
