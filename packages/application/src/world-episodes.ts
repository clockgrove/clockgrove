import {
  COGNITIVE_PRIVACY_CLASS,
  type CognitiveEventDraft,
  ContractDecodeError,
  decodeEpisodeRecorded,
  decodeOpaqueId,
  decodePerceptionRecorded,
  EPISODE_RECORDED_SCHEMA_VERSION,
  type EpisodeRecordedPayload,
  type PerceptionRecordedPayload,
} from "@clockgrove/contracts";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";

import { computePayloadHash } from "./journal-verification.js";

/**
 * The versioned salience policy (Wave 6 §8, RW-0605): which perceptions of structured world events
 * matter enough to become an episode. A perception scores its event type's weight, plus the
 * participant bonus when the actor was the event's actor or direct target, less the reduced-detail
 * penalty; at or above the threshold it forms one `direct` episode. A perception at detail `none` (an
 * event missed through inattention) scores 0. Changing any number here is a new version.
 */
export const SALIENCE_POLICY = Object.freeze({
  version: "clockgrove-salience@1",
  threshold: 4,
  participantBonus: 2,
  reducedPenalty: 1,
  eventWeights: Object.freeze({
    "containment.put": 1,
    "containment.removed": 1,
    "containment.transferred": 1,
    "object.created": 2,
    "object.retired": 2,
    "resource.consumed": 3,
    "resource.offered": 2,
    "resource.transferred": 2,
  } as Readonly<Record<string, number>>),
});

const PARTICIPANT_REASONS: ReadonlySet<string> = new Set(["event-actor", "direct-target"]);

/** The salience of one perception under `SALIENCE_POLICY`. */
export function perceptionSalience(perception: PerceptionRecordedPayload): {
  readonly score: number;
  readonly reason: "participant" | "witness" | "unperceived";
} {
  if (perception.detailLevel === "none") return { score: 0, reason: "unperceived" };
  const participant = PARTICIPANT_REASONS.has(perception.reasonCode);
  const score =
    (SALIENCE_POLICY.eventWeights[perception.sourceEventType] ?? 0) +
    (participant ? SALIENCE_POLICY.participantBonus : 0) -
    (perception.detailLevel === "reduced" ? SALIENCE_POLICY.reducedPenalty : 0);
  return { score: Math.max(0, score), reason: participant ? "participant" : "witness" };
}

/** The ID of an actor's one episode of an experience: its source event, as that actor lived it. */
export function episodeIdOf(sourceEventId: string, actorId: string): string {
  return `episode:${sha256Hex(canonicalBytes(["episode", sourceEventId, actorId]))}`;
}

/**
 * The episode a perception forms, with no model call, or undefined when it is below the salience
 * threshold. It cites the perception and the perceived event, and asserts only what the perception
 * holds: the time, the place and, at `full` detail, the event's actor and target.
 */
export function formEpisode(perception: CognitiveEventDraft): CognitiveEventDraft | undefined {
  if (perception.type !== "PerceptionRecorded") return undefined;
  const perceived = decodePerceptionRecorded(perception.payload);
  const { score, reason } = perceptionSalience(perceived);
  if (score < SALIENCE_POLICY.threshold || perceived.perceived === undefined) return undefined;
  const seen = perceived.perceived;
  const actorId = perception.actorId;
  const episodeId = episodeIdOf(perceived.sourceEventId, actorId);
  const participants = [seen.actorId, seen.targetId].filter(
    (id, index, all): id is string => id !== undefined && all.indexOf(id) === index,
  );
  const payload: EpisodeRecordedPayload = {
    episodeId,
    provenance: {
      ownerActorId: actorId,
      sources: [
        { kind: "perception", id: perceived.perceptionId, revision: perceived.sourceRevision },
        { kind: "event", id: perceived.sourceEventId, revision: perceived.sourceRevision },
      ],
      acquisition: "direct-perception",
      epistemic: "direct",
      policyVersion: SALIENCE_POLICY.version,
      modelVersion: "none",
    },
    label: "direct",
    perceptionIds: [perceived.perceptionId],
    sourceEventId: perceived.sourceEventId,
    sourceEventType: perceived.sourceEventType,
    salience: {
      policyVersion: SALIENCE_POLICY.version,
      score,
      threshold: SALIENCE_POLICY.threshold,
      reason,
    },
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
    payloadHash: computePayloadHash(payload),
    payload: payload as unknown as Readonly<Record<string, unknown>>,
  };
}

/** The typed codes the episode validator refuses with. */
export type EpisodeRefusalCode =
  | "episode-malformed"
  | "episode-perception-not-held"
  | "episode-direct-unsupported"
  | "episode-assertion-unsupported"
  | "episode-salience-unsupported"
  | "episode-route";

/** An episode the validator refused; the transaction that offered it commits nothing. */
export class EpisodeRefusedError extends Error {
  constructor(readonly code: EpisodeRefusalCode) {
    super(`episode refused: ${code}`);
    this.name = "EpisodeRefusedError";
  }
}

/** A perception the actor holds: its owner and its version-2 body. */
export interface HeldPerception {
  readonly actorId: string;
  readonly payload: unknown;
}

/**
 * The first rule an episode breaks, or undefined. `held` maps each perception ID the episode cites to
 * the `PerceptionRecorded` the store holds under it, if any. In order: the episode's perception
 * sources are exactly its `perceptionIds`, each held by the episode's own actor; a `direct` episode
 * has direct provenance and rests only on direct perceptions; every cited perception perceived the
 * episode's one source event (its ID, type and revision, the only event source), and its time, place
 * and participants each appear in a cited perception; its salience is the one `SALIENCE_POLICY`
 * gives the cited perceptions, at or above the threshold.
 */
export function episodeRefusal(
  actorId: string,
  payload: unknown,
  held: ReadonlyMap<string, HeldPerception>,
): EpisodeRefusalCode | undefined {
  let episode: EpisodeRecordedPayload;
  const perceptions: PerceptionRecordedPayload[] = [];
  try {
    episode = decodeEpisodeRecorded(payload);
    if (episode.provenance.ownerActorId !== actorId) return "episode-perception-not-held";
    const cited = new Set(episode.perceptionIds);
    if (
      cited.size !== episode.perceptionIds.length ||
      episode.provenance.sources.some(
        (source) => source.kind === "perception" && !cited.has(source.id),
      )
    )
      return "episode-perception-not-held";
    for (const id of episode.perceptionIds) {
      const perception = held.get(id);
      if (perception === undefined || perception.actorId !== actorId)
        return "episode-perception-not-held";
      const decoded = decodePerceptionRecorded(perception.payload);
      if (decoded.perceptionId !== id || decoded.provenance.ownerActorId !== actorId)
        return "episode-perception-not-held";
      perceptions.push(decoded);
    }
  } catch (error) {
    if (error instanceof ContractDecodeError) return "episode-malformed";
    throw error;
  }
  if (
    episode.label === "direct" &&
    (episode.provenance.epistemic !== "direct" ||
      episode.provenance.acquisition !== "direct-perception" ||
      perceptions.some(
        (perception) =>
          perception.provenance.epistemic !== "direct" ||
          perception.provenance.acquisition !== "direct-perception",
      ))
  )
    return "episode-direct-unsupported";
  // Every cited perception is of the one experienced event, the episode's only event source.
  if (
    perceptions.some(
      (perception) =>
        perception.sourceEventId !== episode.sourceEventId ||
        perception.sourceEventType !== episode.sourceEventType,
    ) ||
    episode.provenance.sources.some(
      (source) =>
        source.kind === "event" &&
        (source.id !== episode.sourceEventId ||
          !perceptions.some((perception) => perception.sourceRevision === source.revision)),
    )
  )
    return "episode-assertion-unsupported";
  const seen = perceptions.flatMap((perception) =>
    perception.perceived === undefined ? [] : [perception.perceived],
  );
  const supported =
    seen.some((perceived) => perceived.simulationTime === episode.simulationTime) &&
    seen.some(
      (perceived) =>
        perceived.spaceId === episode.place.spaceId &&
        episode.place.regionIds.every((region) => perceived.regionIds.includes(region)),
    ) &&
    episode.participants.every((id) =>
      seen.some((perceived) => perceived.actorId === id || perceived.targetId === id),
    );
  if (!supported) return "episode-assertion-unsupported";
  // The salience is recomputed, never taken from the proposer: the most salient cited perception's.
  const salience = perceptions
    .map(perceptionSalience)
    .reduce((best, next) => (next.score > best.score ? next : best));
  if (
    salience.score < SALIENCE_POLICY.threshold ||
    episode.salience.policyVersion !== SALIENCE_POLICY.version ||
    episode.salience.threshold !== SALIENCE_POLICY.threshold ||
    episode.salience.score !== salience.score ||
    episode.salience.reason !== salience.reason
  )
    return "episode-salience-unsupported";
  return undefined;
}
