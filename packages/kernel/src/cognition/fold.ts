import {
  type BeliefRevisedPayload,
  type CognitiveEventDraft,
  decodeEpisodeRecorded,
  decodePerceptionRecorded,
  type EpisodeRecordedPayload,
  RELATIONSHIP_TYPES,
  type RelationshipRevisedPayload,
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
import {
  decayRelationship,
  type RelationshipHistoryRevision,
  type RelationshipPolicy,
  type RelationshipScope,
  relationshipEvidence,
  relationshipIdOf,
  reviseRelationship,
} from "./relationships.js";

/** What the belief fold needs: the policy, the world and timeline, and the revisions already visible. */
export interface WorldBeliefFold {
  readonly policy: BeliefPolicy;
  readonly scope: BeliefScope;
  readonly history: readonly BeliefHistoryRevision[];
}

/**
 * What the relationship fold needs: the policy, the world and timeline, the revisions already
 * visible, the simulation time every known edge decays up to at the end of the fold, and the command
 * that brought the timeline to that time, which the end-of-fold decay revisions belong to.
 */
export interface WorldRelationshipFold {
  readonly policy: RelationshipPolicy;
  readonly scope: RelationshipScope;
  readonly history: readonly RelationshipHistoryRevision[];
  readonly decayUntil: number;
  readonly decayCommandId: string;
}

/**
 * A recorded perception or episode; an episode carries the holder it is evidence about, if any, and
 * a perception, when perceived with `seekingFood`, the food holder its observer is seeking (null when
 * it is seeking none).
 */
export interface PerceivedCognition extends RecordedPerception {
  readonly holder?: EvidenceHolder;
  readonly seekingFood?: string | null;
}

/** How `perceiveWorldCognition` perceives: `seekingFood` attaches what relationships need. */
export interface PerceiveOptions {
  readonly seekingFood?: boolean;
}

/**
 * `foldWorldPerceptions` with learning: `perceiveWorldCognition` then `reviseWorldBeliefs`. After each
 * event's perceptions and episodes come the belief revisions those episodes cause, in episode order.
 * `beliefs.history` and the revisions made earlier in the fold are each belief's history; `revisions`
 * holds only the new ones. With `relationships`, `relationships` holds the relationship revisions
 * (`reviseWorldRelationships`); without, it is empty. The other members do not depend on it. Pure.
 */
export function foldWorldCognition(
  stateBefore: WorldState,
  events: readonly PerceptionSourceEvent[],
  perception: WorldPerceptionPolicy,
  beliefs: WorldBeliefFold,
  relationships?: WorldRelationshipFold,
): {
  readonly perceptions: RecordedPerception[];
  readonly revisions: BeliefHistoryRevision[];
  readonly relationships: RecordedPerception[];
  readonly state: WorldState;
} {
  const perceived = perceive(stateBefore, events, perception, relationships !== undefined);
  const revised = reviseWorldBeliefs(perceived.perceptions, beliefs);
  return {
    perceptions: revised.perceptions,
    revisions: revised.revisions,
    relationships:
      relationships === undefined
        ? []
        : reviseWorldRelationships(perceived.perceptions, relationships),
    state: perceived.state,
  };
}

/**
 * The drafts `foldWorldPerceptions` gives, each episode carrying the holder it is evidence about, read
 * from the state after its event. With `seekingFood`, each perception also carries the food holder
 * its observer is seeking after the event (null for none), which `reviseWorldRelationships` needs; a
 * caller that revises relationships in a second step perceives with it. Needs the world state; makes
 * no revision. Pure.
 */
export function perceiveWorldCognition(
  stateBefore: WorldState,
  events: readonly PerceptionSourceEvent[],
  perception: WorldPerceptionPolicy,
  options: PerceiveOptions = {},
): { readonly perceptions: PerceivedCognition[]; readonly state: WorldState } {
  return perceive(stateBefore, events, perception, options.seekingFood === true);
}

function perceive(
  stateBefore: WorldState,
  events: readonly PerceptionSourceEvent[],
  perception: WorldPerceptionPolicy,
  seeking: boolean,
): { readonly perceptions: PerceivedCognition[]; readonly state: WorldState } {
  const declared = new Set(perception.actors);
  const perceptions: PerceivedCognition[] = [];
  let state = stateBefore;
  for (const source of events) {
    state = replayWorldEvents(state, [source.kernelEvent]);
    const perceived = perceiveWorldEvent(state, source, perception, declared);
    for (const entry of perceived.perceptions) {
      const seekingFood =
        seeking && entry.draft.type === "PerceptionRecorded"
          ? (seekingFoodOf(state, entry.draft.actorId) ?? null)
          : undefined;
      perceptions.push(seekingFood === undefined ? entry : { ...entry, seekingFood });
    }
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

function seekingFoodOf(state: WorldState, actorId: string): string | undefined {
  const action = state.entities.find((entity) => entity.objectId === actorId)?.selectedAction;
  return action?.kind === "seek-food" ? action.targetObjectId : undefined;
}

/**
 * The relationship revisions the perceptions in `perceived` cause, against `fold.history` and the
 * revisions made earlier in this call, in perception order, each with the command it belongs to.
 * Before an evidence revision, its edge decays up to the evidence's time (a decay due at that very
 * time comes first); these and the evidence revision belong to the perception's command. At the end
 * every known edge decays up to `fold.decayUntil`, in relationship ID order, under
 * `fold.decayCommandId`. Every perception must carry `seekingFood` (`perceiveWorldCognition` with
 * `seekingFood`), else a `RangeError`: without it no harm could be read. Needs no world state. Pure.
 */
export function reviseWorldRelationships(
  perceived: readonly PerceivedCognition[],
  fold: WorldRelationshipFold,
): RecordedPerception[] {
  const histories = new Map<string, RelationshipHistoryRevision[]>();
  for (const revision of [...fold.history].sort(
    (left, right) => left.payload.revision - right.payload.revision,
  )) {
    const history = histories.get(revision.payload.relationshipId);
    if (history === undefined) histories.set(revision.payload.relationshipId, [revision]);
    else history.push(revision);
  }
  const drafts: RecordedPerception[] = [];
  const append = (
    relationshipId: string,
    commandId: string,
    made: readonly CognitiveEventDraft[],
  ): void => {
    const history = histories.get(relationshipId) ?? [];
    for (const draft of made) {
      drafts.push({ commandId, draft });
      history.push({
        timelineId: fold.scope.timelineId,
        payload: draft.payload as unknown as RelationshipRevisedPayload,
      });
    }
    if (history.length > 0) histories.set(relationshipId, history);
  };
  for (const { commandId, draft, seekingFood } of perceived) {
    if (draft.type !== "PerceptionRecorded") continue;
    if (seekingFood === undefined)
      throw new RangeError(
        "relationship evidence needs each perception's seekingFood: perceive with { seekingFood: true }",
      );
    const evidence = relationshipEvidence(decodePerceptionRecorded(draft.payload), seekingFood);
    if (evidence === undefined) continue;
    for (const type of RELATIONSHIP_TYPES) {
      if (fold.policy.evidence[evidence.kind][type] === 0) continue;
      const relationshipId = relationshipIdOf(
        fold.scope.worldId,
        evidence.fromActorId,
        evidence.toActorId,
        type,
      );
      append(
        relationshipId,
        commandId,
        decayRelationship(
          histories.get(relationshipId) ?? [],
          evidence.simulationTime,
          fold.policy,
          fold.scope,
        ),
      );
      const revised = reviseRelationship(
        histories.get(relationshipId) ?? [],
        evidence,
        type,
        fold.policy,
        fold.scope,
      );
      if (revised !== undefined) append(relationshipId, commandId, [revised]);
    }
  }
  for (const relationshipId of [...histories.keys()].sort()) {
    const history = histories.get(relationshipId) ?? [];
    append(
      relationshipId,
      fold.decayCommandId,
      decayRelationship(history, fold.decayUntil, fold.policy, fold.scope),
    );
  }
  return drafts;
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

/**
 * Every actor's `learnedCognition`, merged into one record sorted by ref; when the policy learns,
 * with the policy's `assumedFreshness` and every actor's `contradicted` beliefs, sorted by ref.
 */
export function worldLearnedCognition(
  actorIds: readonly string[],
  beliefs: readonly BeliefRevisedPayload[],
  episodes: readonly EpisodeRecordedPayload[],
  policy: BeliefPolicy,
): LearnedCognition {
  const byRef = (left: LearnedEntry, right: LearnedEntry) =>
    left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0;
  const learned = actorIds.map((actorId) => learnedCognition(actorId, beliefs, episodes, policy));
  const entries: LearnedEntry[] = learned.flatMap((cognition) => cognition.entries);
  const contradicted: LearnedEntry[] = learned.flatMap((cognition) => cognition.contradicted ?? []);
  const cognition: LearnedCognition = {
    schemaVersion: 1,
    source: "learned",
    entries: entries.sort(byRef),
    ...(policy.learning
      ? { assumedFreshness: policy.assumedFreshness, contradicted: contradicted.sort(byRef) }
      : {}),
  };
  validateLearnedCognition(cognition);
  return cognition;
}
