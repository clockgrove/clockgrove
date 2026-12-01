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

/** A recorded perception or episode; an episode carries the holder it is evidence about, if any. */
export interface PerceivedCognition extends RecordedPerception {
  readonly holder?: EvidenceHolder;
}

/**
 * `foldWorldPerceptions` with learning: `perceiveWorldCognition` then `reviseWorldBeliefs`. After each
 * event's perceptions and episodes come the belief revisions those episodes cause, in episode order.
 * `beliefs.history` and the revisions made earlier in the fold are each belief's history; `revisions`
 * holds only the new ones. Pure.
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
  const perceived = perceiveWorldCognition(stateBefore, events, perception);
  const revised = reviseWorldBeliefs(perceived.perceptions, beliefs);
  return { perceptions: revised.perceptions, revisions: revised.revisions, state: perceived.state };
}

/**
 * The drafts `foldWorldPerceptions` gives, each episode carrying the holder it is evidence about, read
 * from the state after its event. Needs the world state; makes no revision. Pure.
 */
export function perceiveWorldCognition(
  stateBefore: WorldState,
  events: readonly PerceptionSourceEvent[],
  perception: WorldPerceptionPolicy,
): { readonly perceptions: PerceivedCognition[]; readonly state: WorldState } {
  const declared = new Set(perception.actors);
  const perceptions: PerceivedCognition[] = [];
  let state = stateBefore;
  for (const source of events) {
    state = replayWorldEvents(state, [source.kernelEvent]);
    const perceived = perceiveWorldEvent(state, source, perception, declared);
    perceptions.push(...perceived.perceptions);
    for (const entry of perceived.episodes) {
      const holder = holderOf(
        state,
        decodeEpisodeRecorded(entry.draft.payload),
        entry.draft.actorId,
      );
      perceptions.push(holder === undefined ? entry : { ...entry, holder });
    }
  }
  return { perceptions, state };
}

/**
 * The belief revisions the episodes in `perceived` cause, against `beliefs.history` and the revisions
 * made earlier in this call. Needs no world state. `perceptions` is `perceived` without holders, each
 * event's revisions placed after its episodes. Pure.
 */
export function reviseWorldBeliefs(
  perceived: readonly PerceivedCognition[],
  beliefs: WorldBeliefFold,
): { readonly perceptions: RecordedPerception[]; readonly revisions: BeliefHistoryRevision[] } {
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
  // Episodes are formed from their event's perceptions, so an event's episodes form one run that
  // ends at the next perception; its revisions go at the end of the run.
  let pending: RecordedPerception[] = [];
  const flush = (): void => {
    perceptions.push(...pending);
    pending = [];
  };
  for (const { commandId, draft, holder } of perceived) {
    if (draft.type !== "EpisodeRecorded") {
      flush();
      perceptions.push({ commandId, draft });
      continue;
    }
    perceptions.push({ commandId, draft });
    const episode = decodeEpisodeRecorded(draft.payload);
    const owner = draft.actorId;
    const evidence = episodeEvidence(episode, owner, holder);
    if (evidence === undefined) continue;
    const beliefId = beliefIdOf(beliefs.scope.worldId, owner, {
      subject: evidence.subject,
      relation: evidence.relation,
      object: owner,
    });
    const history = histories.get(beliefId) ?? [];
    const revised = reviseBelief(history, episode, owner, evidence, beliefs.policy, beliefs.scope);
    if (revised === undefined) continue;
    const revision: BeliefHistoryRevision = {
      timelineId: beliefs.scope.timelineId,
      payload: revised.payload as unknown as BeliefRevisedPayload,
    };
    pending.push({ commandId, draft: revised });
    revisions.push(revision);
    histories.set(beliefId, [...history, revision]);
  }
  flush();
  return { perceptions, revisions };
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
