import {
  type BeliefRevisedPayload,
  decodeEpisodeRecorded,
  type EpisodeRecordedPayload,
} from "@clockgrove/contracts";
import {
  type LearnedCognition,
  type LearnedEntry,
  replayWorldEvents,
  validateLearnedCognition,
  type WorldState,
} from "@clockgrove/domain";
import {
  type BeliefHistoryRevision,
  type BeliefPolicy,
  type BeliefScope,
  beliefIdOf,
  type EvidenceHolder,
  episodeEvidence,
  learnedCognition,
  reviseBelief,
} from "./beliefs.js";
import {
  type PerceptionSourceEvent,
  perceiveWorldEvent,
  type RecordedPerception,
  type WorldPerceptionPolicy,
} from "./perceptions.js";

/** What the belief fold needs: the policy, the world and timeline, and the revisions already visible. */
export interface WorldBeliefFold {
  readonly policy: BeliefPolicy;
  readonly scope: BeliefScope;
  readonly history: readonly BeliefHistoryRevision[];
}

/**
 * `foldWorldPerceptions` with learning: after each event's perceptions and episodes, the belief
 * revisions those episodes cause (`episodeEvidence`, `reviseBelief`), in episode order. The holder an
 * episode is evidence about is read from the state after its event. `beliefs.history` and the
 * revisions made earlier in the fold are each belief's history; `revisions` holds only the new ones.
 * Pure.
 */
export function foldWorldCognition(
  stateBefore: WorldState,
  events: readonly PerceptionSourceEvent[],
  perception: WorldPerceptionPolicy,
  beliefs: WorldBeliefFold,
): {
  readonly perceptions: RecordedPerception[];
  readonly revisions: BeliefHistoryRevision[];
  readonly state: WorldState;
} {
  const declared = new Set(perception.actors);
  const histories = new Map<string, BeliefHistoryRevision[]>();
  for (const revision of [...beliefs.history].sort(
    (left, right) => left.payload.revision - right.payload.revision,
  )) {
    const history = histories.get(revision.payload.beliefId);
    if (history === undefined) histories.set(revision.payload.beliefId, [revision]);
    else history.push(revision);
  }
  const perceptions: RecordedPerception[] = [];
  const revisions: BeliefHistoryRevision[] = [];
  let state = stateBefore;
  for (const source of events) {
    state = replayWorldEvents(state, [source.kernelEvent]);
    const perceived = perceiveWorldEvent(state, source, perception, declared);
    perceptions.push(...perceived.perceptions, ...perceived.episodes);
    for (const { draft } of perceived.episodes) {
      const episode = decodeEpisodeRecorded(draft.payload);
      const owner = draft.actorId;
      const evidence = episodeEvidence(episode, owner, holderOf(state, episode, owner));
      if (evidence === undefined) continue;
      const beliefId = beliefIdOf(beliefs.scope.worldId, owner, {
        subject: evidence.subject,
        relation: evidence.relation,
        object: owner,
      });
      const history = histories.get(beliefId) ?? [];
      const revised = reviseBelief(
        history,
        episode,
        owner,
        evidence,
        beliefs.policy,
        beliefs.scope,
      );
      if (revised === undefined) continue;
      const revision: BeliefHistoryRevision = {
        timelineId: beliefs.scope.timelineId,
        payload: revised.payload as unknown as BeliefRevisedPayload,
      };
      perceptions.push({ commandId: source.commandId, draft: revised });
      revisions.push(revision);
      histories.set(beliefId, [...history, revision]);
    }
  }
  return { perceptions, revisions, state };
}

function holderOf(
  state: WorldState,
  episode: EpisodeRecordedPayload,
  owner: string,
): EvidenceHolder | undefined {
  for (const participant of episode.participants) {
    if (participant === owner) continue;
    const entity = state.entities.find((candidate) => candidate.objectId === participant);
    if (entity?.resource === undefined) continue;
    const { kind, quantity } = entity.resource;
    return {
      objectId: participant,
      resourceKind: kind === "food" || kind === "water" ? kind : undefined,
      quantityAfter: quantity,
    };
  }
  return undefined;
}

/** Every actor's `learnedCognition`, merged into one record sorted by ref. */
export function worldLearnedCognition(
  actorIds: readonly string[],
  beliefs: readonly BeliefRevisedPayload[],
  episodes: readonly EpisodeRecordedPayload[],
  policy: BeliefPolicy,
): LearnedCognition {
  const entries: LearnedEntry[] = actorIds.flatMap(
    (actorId) => learnedCognition(actorId, beliefs, episodes, policy).entries,
  );
  const cognition: LearnedCognition = {
    schemaVersion: 1,
    source: "learned",
    entries: entries.sort((left, right) =>
      left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0,
    ),
  };
  validateLearnedCognition(cognition);
  return cognition;
}
