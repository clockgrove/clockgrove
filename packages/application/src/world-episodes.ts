import {
  ContractDecodeError,
  decodeEpisodeRecorded,
  decodePerceptionRecorded,
  type EpisodeRecordedPayload,
  type PerceptionRecordedPayload,
} from "@clockgrove/contracts";
import {
  DEED_SALIENCE_POLICY,
  episodeSaliencePolicy,
  MODEL_SALIENCE_POLICY,
  perceptionSalience,
  salienceScoringCandidate,
  TESTIMONY_SALIENCE_POLICY,
  testimonyFastPath,
} from "@clockgrove/kernel";

export {
  episodeIdOf,
  formEpisode,
  MODEL_SALIENCE_POLICY,
  perceptionSalience,
  SALIENCE_POLICY,
  TESTIMONY_SALIENCE_POLICY,
} from "@clockgrove/kernel";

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
 * gives the cited perceptions, at or above the threshold. Under `MODEL_SALIENCE_POLICY` the recorded
 * score is the model's and is not recomputed: it must be an integer from the policy's threshold to its
 * maximum, every cited perception a scoring candidate, the reason the perceiver's role, and its
 * `modelVersion` the scoring model's, never `none`. Under `TESTIMONY_SALIENCE_POLICY` every cited
 * perception is directly given testimony the table scores below its threshold, and the score is the
 * threshold. Under `DEED_SALIENCE_POLICY` likewise, for a perceived event the table scores below it.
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
      seen.some(
        ({ actorId, actorIds, targetId }) =>
          actorId === id || targetId === id || actorIds?.includes(id),
      ),
    );
  if (!supported) return "episode-assertion-unsupported";
  const salience = perceptions
    .map(perceptionSalience)
    .reduce((best, next) => (next.score > best.score ? next : best));
  if (episode.salience.policyVersion === MODEL_SALIENCE_POLICY.version) {
    const { score } = episode.salience;
    return perceptions.every(salienceScoringCandidate) &&
      Number.isInteger(score) &&
      score >= MODEL_SALIENCE_POLICY.threshold &&
      score <= MODEL_SALIENCE_POLICY.maxScore &&
      episode.salience.threshold === MODEL_SALIENCE_POLICY.threshold &&
      episode.provenance.policyVersion === MODEL_SALIENCE_POLICY.version &&
      episode.provenance.modelVersion !== "none" &&
      episode.provenance.modelVersion !== "" &&
      episode.salience.reason === salience.reason
      ? undefined
      : "episode-salience-unsupported";
  }
  const fast = [TESTIMONY_SALIENCE_POLICY, DEED_SALIENCE_POLICY].find(
    ({ version }) => version === episode.salience.policyVersion,
  );
  if (fast !== undefined)
    return perceptions.every(
      fast === TESTIMONY_SALIENCE_POLICY ? testimonyFastPath : salienceScoringCandidate,
    ) &&
      episode.salience.score === fast.threshold &&
      episode.salience.threshold === fast.threshold &&
      episode.provenance.policyVersion === fast.version &&
      episode.provenance.modelVersion === "none" &&
      episode.salience.reason === salience.reason
      ? undefined
      : "episode-salience-unsupported";
  // The salience is recomputed, never taken from the proposer: the most salient cited perception's.
  const policy = episodeSaliencePolicy(episode.sourceEventType, perceptions[0]?.resolverVersion);
  if (
    salience.score < policy.threshold ||
    episode.salience.policyVersion !== policy.version ||
    episode.salience.threshold !== policy.threshold ||
    episode.salience.score !== salience.score ||
    episode.salience.reason !== salience.reason
  )
    return "episode-salience-unsupported";
  return undefined;
}
