// package-export: *

import {
  COGNITIVE_PRIVACY_CLASS,
  type CognitiveEventDraft,
  decodeOpaqueId,
  decodePerceptionRecorded,
  EPISODE_RECORDED_SCHEMA_VERSION,
  type EpisodeRecordedPayload,
  type PerceptionRecordedPayload,
} from "@clockgrove/contracts";
import { canonicalBytes } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";

/**
 * The versioned salience policy (Wave 6 §8, RW-0605): which perceptions of structured world events
 * matter enough to become an episode. A perception scores its event type's weight, plus the
 * participant bonus when the actor was the event's actor or direct target, less the reduced-detail
 * penalty. At or above the threshold it forms an episode, `hearsay` for Tell and `direct` for
 * other experiences. A `movement.completed` perceived
 * with a target, an actor arriving at its empty food holder or rainy shelter, weighs `emptyArrivalWeight`
 * instead, so the arriving actor forms an episode of it and a witness does not. A perception at detail
 * `none` (an event missed through inattention) scores 0. Changing any number here is a new version;
 * version 2 added `emptyArrivalWeight`.
 */
export const SALIENCE_POLICY = Object.freeze({
  version: "clockgrove-salience@2",
  threshold: 4,
  participantBonus: 2,
  reducedPenalty: 1,
  emptyArrivalWeight: 2,
  eventWeights: Object.freeze({
    "containment.put": 1,
    "containment.removed": 1,
    "containment.transferred": 1,
    "object.created": 2,
    "object.retired": 2,
    "resource.consumed": 3,
    "resource.offered": 2,
    "resource.transferred": 2,
    "social.told": 4,
    "social.taught": 4,
    "social.demonstrated": 4,
  } as Readonly<Record<string, number>>),
});

const PARTICIPANT_REASONS: ReadonlySet<string> = new Set(["event-actor", "direct-target"]);

/** Reading an exact attributed edition is salient testimony, with the same weight as Tell. */
export function episodeSaliencePolicy(
  sourceEventType: string,
  resolverVersion?: string,
): Omit<typeof SALIENCE_POLICY, "version"> & { readonly version: string } {
  if (
    sourceEventType === "resident.took" ||
    sourceEventType === "resident.dropped" ||
    sourceEventType === "resident.gave"
  )
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-resident-handling@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        // A full participant remembers their own handling. Witnesses still use deed salience.
        [sourceEventType]: SALIENCE_POLICY.threshold - SALIENCE_POLICY.participantBonus,
      },
    };
  if (sourceEventType === "visitor.care" && resolverVersion === "visitor-fall@1")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-witnessed-fall@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        [sourceEventType]: SALIENCE_POLICY.threshold,
      },
    };
  if (resolverVersion === "visitor.injury@1")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-witnessed-injury@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        [sourceEventType]: SALIENCE_POLICY.threshold,
      },
    };
  if (sourceEventType === "VisitorTransition")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-visitor-passage-salience@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        VisitorTransition: SALIENCE_POLICY.threshold,
      },
    };
  if (sourceEventType === "shop.paid")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-sale-salience@1",
      eventWeights: { ...SALIENCE_POLICY.eventWeights, "shop.paid": SALIENCE_POLICY.threshold },
    };
  if (sourceEventType === "visitor.use")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-visitor-use-salience@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        "visitor.use": SALIENCE_POLICY.threshold,
      },
    };
  if (sourceEventType === "visitor.media")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-visitor-media-salience@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        "visitor.media": SALIENCE_POLICY.threshold,
      },
    };
  // Game endings are heard and failed tries are seen. Clashes use their own rule in formClashEpisode.
  if (sourceEventType === "visitor.commons")
    return {
      ...SALIENCE_POLICY,
      version:
        resolverVersion === "visitor.failed-try@1"
          ? "clockgrove-failed-try-salience@1"
          : "clockgrove-game-ending-salience@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        "visitor.commons": SALIENCE_POLICY.threshold,
      },
    };
  if (sourceEventType === "VisitorSpeech" || sourceEventType === "visitor.quiet")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-visitor-speech-salience@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        [sourceEventType]: SALIENCE_POLICY.threshold,
      },
    };
  // Only the resident who completed the exchange receives this perception.
  if (sourceEventType === "visitor.sale")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-visitor-sale-salience@1",
      eventWeights: { ...SALIENCE_POLICY.eventWeights, "visitor.sale": SALIENCE_POLICY.threshold },
    };
  // The end of an offer one made or was made, told to them alone.
  if (sourceEventType === "trade.lapsed")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-trade-lapse-salience@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        "trade.lapsed": SALIENCE_POLICY.threshold,
      },
    };
  // What a carrier was sent to say, to whom it is for.
  if (sourceEventType === "order.told")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-order-words-salience@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        "order.told": SALIENCE_POLICY.threshold,
      },
    };
  if (sourceEventType === "visitor.sound" || sourceEventType === "visitor.hearing")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-visitor-sound-salience@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        // Even one heard faintly, from another room, is remembered.
        [sourceEventType]: SALIENCE_POLICY.threshold + SALIENCE_POLICY.reducedPenalty,
      },
    };
  if (sourceEventType === "visitor.sense")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-witnessed-light-salience@1",
      eventWeights: { ...SALIENCE_POLICY.eventWeights, "visitor.sense": SALIENCE_POLICY.threshold },
    };
  if (sourceEventType === "visitor.examined")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-visitor-examined-salience@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        "visitor.examined": SALIENCE_POLICY.threshold,
      },
    };
  if (sourceEventType === "belief.acted")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-belief-act-salience@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        "belief.acted": SALIENCE_POLICY.threshold,
      },
    };
  if (sourceEventType === "confrontation.resolved")
    return {
      ...SALIENCE_POLICY,
      version: "clockgrove-confrontation-salience@1",
      eventWeights: {
        ...SALIENCE_POLICY.eventWeights,
        "confrontation.resolved": SALIENCE_POLICY.threshold,
      },
    };
  return sourceEventType === "guide.read"
    ? {
        ...SALIENCE_POLICY,
        version: "clockgrove-guide-salience@1",
        eventWeights: {
          ...SALIENCE_POLICY.eventWeights,
          "guide.read": SALIENCE_POLICY.eventWeights["social.told"]!,
        },
      }
    : SALIENCE_POLICY;
}

/** The salience of one perception under `SALIENCE_POLICY`. */
export function perceptionSalience(perception: PerceptionRecordedPayload): {
  readonly score: number;
  readonly reason: "participant" | "witness" | "unperceived";
} {
  const policy = episodeSaliencePolicy(perception.sourceEventType, perception.resolverVersion);
  if (perception.detailLevel === "none") return { score: 0, reason: "unperceived" };
  const participant = PARTICIPANT_REASONS.has(perception.reasonCode);
  if (
    perception.perceived?.handling ||
    perception.perceived?.wayHelp ||
    perception.perceived?.releasedWays
  )
    return {
      score: policy.threshold,
      reason: perception.perceived.wayHelp ? "participant" : "witness",
    };
  const weight =
    perception.sourceEventType === "movement.completed" &&
    perception.perceived?.targetId !== undefined
      ? policy.emptyArrivalWeight
      : // Ordinary changes of amounts are remembered for their deeds alone.
        perception.sourceEventType === "visitor.commons" &&
          perception.modality !== "sound" &&
          perception.resolverVersion !== "visitor.failed-try@1"
        ? 0
        : (policy.eventWeights[perception.sourceEventType] ?? 0);
  const score =
    weight +
    (participant ? policy.participantBonus : 0) -
    (perception.detailLevel === "reduced" ? policy.reducedPenalty : 0);
  return { score: Math.max(0, score), reason: participant ? "participant" : "witness" };
}

/** The ID of an actor's one episode of an experience: its source event, as that actor lived it. */
export function episodeIdOf(sourceEventId: string, actorId: string): string {
  return `episode:${sha256Hex(canonicalBytes(["episode", sourceEventId, actorId]))}`;
}

/**
 * The decision model's scored salience: a perception the table left below its threshold forms an
 * episode when the model scores it, on a 0 to `maxScore` scale, at or above `threshold`. The
 * threshold equals the table's, so consolidation's `salienceFloor` keeps its meaning. Changing any
 * number here is a new version.
 */
export const MODEL_SALIENCE_POLICY = Object.freeze({
  version: "clockgrove-salience-model@1",
  threshold: 4,
  maxScore: 10,
});

/** Testimony an actor is given directly; the table always scores it, never the model. */
export const TESTIMONY_EVENT_TYPES: ReadonlySet<string> = new Set([
  "social.told",
  "social.taught",
  "social.demonstrated",
  "guide.read",
]);

/**
 * The exact fast path for testimony an actor is directly given: a perceived (detail other than
 * `none`) perception of a testimony event type the table scores below its threshold, such as a
 * reduced-detail recipient of a demonstration, still forms an episode with no model call, under this
 * policy and scoring its threshold. Testimony the table already remembers keeps the table's version.
 */
export const TESTIMONY_SALIENCE_POLICY = Object.freeze({
  version: "clockgrove-testimony-salience@1",
  threshold: SALIENCE_POLICY.threshold,
});

/**
 * A deed an observer can tell was done always forms an episode, however lightly its event would
 * otherwise weigh: a belief cites the episode it came from. It scores its threshold.
 */
export const DEED_SALIENCE_POLICY = Object.freeze({
  version: "clockgrove-deed-salience@1",
  threshold: SALIENCE_POLICY.threshold,
});

/** Whether a perception takes the testimony fast path (`TESTIMONY_SALIENCE_POLICY`). */
export function testimonyFastPath(perception: PerceptionRecordedPayload): boolean {
  return (
    perception.detailLevel !== "none" &&
    perception.perceived !== undefined &&
    TESTIMONY_EVENT_TYPES.has(perception.sourceEventType) &&
    perceptionSalience(perception).score <
      episodeSaliencePolicy(perception.sourceEventType, perception.resolverVersion).threshold
  );
}

/**
 * Whether the model may score a perception: perceived, not testimony, and below the table threshold.
 * Deterministic code may say yes, never a final no: what the table remembers stays a fast path.
 */
export function salienceScoringCandidate(perception: PerceptionRecordedPayload): boolean {
  return (
    perception.detailLevel !== "none" &&
    perception.perceived !== undefined &&
    !TESTIMONY_EVENT_TYPES.has(perception.sourceEventType) &&
    perceptionSalience(perception).score <
      episodeSaliencePolicy(perception.sourceEventType, perception.resolverVersion).threshold
  );
}

/** A model score recorded for a scoring candidate, with the model that gave it. */
export interface ModelSalienceScore {
  readonly score: number;
  /** The model that scored it, recorded as the episode's `modelVersion`; never `none`. */
  readonly modelVersion: string;
}

/**
 * The episode a perception forms, with no model call, or undefined when it is below the salience
 * threshold. It cites the perception and the perceived event, and asserts only what the perception
 * holds: the time, the place and, at `full` detail, the event's actor and target. Directly given
 * testimony always forms one (`TESTIMONY_SALIENCE_POLICY`). With `scored`, a model score recorded
 * for a scoring candidate, it forms the episode under `MODEL_SALIENCE_POLICY` when the score is an
 * integer from its threshold to its maximum, attributed to the scoring model.
 */
export function formEpisode(
  perception: CognitiveEventDraft,
  scored?: ModelSalienceScore,
): CognitiveEventDraft | undefined {
  if (perception.type !== "PerceptionRecorded") return undefined;
  const perceived = decodePerceptionRecorded(perception.payload);
  const { score, reason } = perceptionSalience(perceived);
  if (scored !== undefined) {
    if (
      !salienceScoringCandidate(perceived) ||
      !Number.isInteger(scored.score) ||
      scored.score < MODEL_SALIENCE_POLICY.threshold ||
      scored.score > MODEL_SALIENCE_POLICY.maxScore ||
      scored.modelVersion === "" ||
      scored.modelVersion === "none" ||
      reason === "unperceived"
    )
      return undefined;
    return episodeDraft(
      perception,
      perceived,
      {
        policyVersion: MODEL_SALIENCE_POLICY.version,
        score: scored.score,
        threshold: MODEL_SALIENCE_POLICY.threshold,
        reason,
      },
      scored.modelVersion,
    );
  }
  if (testimonyFastPath(perceived))
    return episodeDraft(perception, perceived, {
      policyVersion: TESTIMONY_SALIENCE_POLICY.version,
      score: TESTIMONY_SALIENCE_POLICY.threshold,
      threshold: TESTIMONY_SALIENCE_POLICY.threshold,
      reason,
    });
  const policy = episodeSaliencePolicy(perceived.sourceEventType, perceived.resolverVersion);
  if (score < policy.threshold || perceived.perceived === undefined) return undefined;
  return episodeDraft(perception, perceived, {
    policyVersion: policy.version,
    score,
    threshold: policy.threshold,
    reason,
  });
}

/** A full view of a clash carries the same weight as hearing it in full. */
export function formClashEpisode(perception: CognitiveEventDraft): CognitiveEventDraft | undefined {
  const perceived = decodePerceptionRecorded(perception.payload);
  if (perceived.detailLevel !== "full" || !perceived.perceived) return undefined;
  const { reason } = perceptionSalience(perceived);
  return episodeDraft(perception, perceived, {
    policyVersion: "clockgrove-clash-salience@1",
    score: SALIENCE_POLICY.threshold,
    threshold: SALIENCE_POLICY.threshold,
    reason,
  });
}

/** The episode a perception of a deed forms where `formEpisode` gives none, or undefined. */
export function formDeedEpisode(perception: CognitiveEventDraft): CognitiveEventDraft | undefined {
  if (perception.type !== "PerceptionRecorded") return undefined;
  const perceived = decodePerceptionRecorded(perception.payload);
  const { reason } = perceptionSalience(perceived);
  if (reason === "unperceived" || perceived.perceived === undefined) return undefined;
  return episodeDraft(perception, perceived, {
    policyVersion: DEED_SALIENCE_POLICY.version,
    score: DEED_SALIENCE_POLICY.threshold,
    threshold: DEED_SALIENCE_POLICY.threshold,
    reason,
  });
}

function episodeDraft(
  perception: CognitiveEventDraft,
  perceived: PerceptionRecordedPayload,
  salience: EpisodeRecordedPayload["salience"],
  modelVersion = "none",
): CognitiveEventDraft {
  const seen = perceived.perceived!;
  const actorId = perception.actorId;
  const episodeId = episodeIdOf(perceived.sourceEventId, actorId);
  const participants = [
    seen.actorId,
    ...(seen.actorIds ?? []),
    // Handling uses its perceived label at recall. A target id in indexed text could name a hidden thing.
    seen.handling ? undefined : seen.targetId,
  ].filter((id, index, all): id is string => id !== undefined && all.indexOf(id) === index);
  const testimony =
    perceived.sourceEventType === "social.told" ||
    perceived.sourceEventType === "social.taught" ||
    perceived.sourceEventType === "guide.read";
  const payload: EpisodeRecordedPayload = {
    episodeId,
    provenance: {
      ownerActorId: actorId,
      sources: [
        { kind: "perception", id: perceived.perceptionId, revision: perceived.sourceRevision },
        { kind: "event", id: perceived.sourceEventId, revision: perceived.sourceRevision },
      ],
      acquisition: testimony ? "testimony" : "direct-perception",
      epistemic: testimony ? "hearsay" : "direct",
      policyVersion: salience.policyVersion,
      modelVersion,
    },
    label: testimony ? "hearsay" : "direct",
    perceptionIds: [perceived.perceptionId],
    sourceEventId: perceived.sourceEventId,
    sourceEventType: perceived.sourceEventType,
    salience,
    simulationTime: seen.simulationTime,
    place: { spaceId: seen.spaceId, regionIds: seen.regionIds },
    participants,
  };
  return {
    schemaVersion: EPISODE_RECORDED_SCHEMA_VERSION,
    eventId: decodeOpaqueId(episodeId, "EventId"),
    type: "EpisodeRecorded",
    actorId,
    simulationTime: perception.simulationTime,
    privacyClass: COGNITIVE_PRIVACY_CLASS,
    payloadHash: `sha256:${sha256Hex(canonicalBytes(payload))}`,
    payload: payload as unknown as Readonly<Record<string, unknown>>,
  };
}
