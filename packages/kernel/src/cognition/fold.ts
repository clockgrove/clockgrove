// package-export: *

import {
  type BeliefRelation,
  type BeliefRevisedPayload,
  type CognitiveEventDraft,
  type DeedClaim,
  type DeedKind,
  decodeEpisodeRecorded,
  decodePerceptionRecorded,
  type EpisodeRecordedPayload,
  isDeedKind,
  type PlanClaim,
  RELATIONSHIP_TYPES,
  type RelationshipRevisedPayload,
} from "@clockgrove/contracts";
import {
  findEntity,
  type LearnedCognition,
  type LearnedEntry,
  movementCompletionTime,
  replayWorldEvents,
  validateLearnedCognition,
  type WorldState,
} from "@clockgrove/domain";
import {
  type BeliefEvidenceInput,
  type BeliefHistoryRevision,
  type BeliefPolicy,
  type BeliefScope,
  beliefIdOf,
  beliefRevisionDraft,
  checkBeliefHistory,
  type EvidenceHolder,
  episodeEvidence,
  holdsPlan,
  learnedCognition,
  learningOn,
  learnPlan,
  planIdOf,
  planReportTimely,
  propositionOf,
  reviseBelief,
  whereaboutsEvidence,
} from "./beliefs.js";
import {
  agreedTransfers,
  type DoneDeed,
  deedsOfEvent,
  hearDeed,
  type ObservedDeed,
  reviseDeedBelief,
} from "./deeds.js";
import { guessRulesOf, reviseGuesses } from "./guesses.js";
import {
  addDeliveryNotices,
  addMarksInNewLight,
  addWayNotices,
  cognitionTime,
  declaredActors,
  type PerceptionSourceEvent,
  perceiveElements,
  perceiveRecordedSpeech,
  perceiveWorldEvent,
  type RecordedPerception,
  type SpeechSource,
  type UseSource,
  type WorldPerceptionPolicy,
} from "./perceptions.js";
import { relationshipMagnitude } from "./regard.js";
import {
  DEFAULT_RELATIONSHIP_POLICY,
  decayRelationship,
  freezeRelationship,
  type RelationshipHistoryRevision,
  type RelationshipOwnerDeath,
  type RelationshipPolicy,
  type RelationshipScope,
  relationshipEvidence,
  relationshipIdOf,
  relationshipsOn,
  reviseRelationship,
  startingTrust,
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
  readonly ownerDeaths?: ReadonlyMap<string, RelationshipOwnerDeath>;
}

/**
 * A recorded perception or episode. A relevant episode carries firsthand evidence or a statement's
 * claim. With `seekingFood`, a perception carries the food holder its observer seeks (null when
 * it seeks none).
 */
interface Testimony {
  readonly sourceSequence?: number;
  readonly speakerId: string;
  readonly subjectId: string;
  readonly relation: BeliefRelation | DeedKind | "plan";
  /** Exactly with `is-at`: where the subject is said to be. */
  readonly placeId?: string;
  /** What is said of the deed `subjectId`, for a kind of deed. */
  readonly deed?: DeedClaim;
  readonly plan?: PlanClaim;
}

export interface PerceivedCognition extends RecordedPerception {
  readonly sourceSequence?: number;
  readonly testimony?: Testimony;
  /** What an episode's owner could tell of each deed it saw or heard done. */
  readonly deeds?: readonly ObservedDeed[];
  /** What an act on a belief showed the episode's owner about where a thing is. */
  readonly whereabouts?: readonly BeliefEvidenceInput[];
  readonly holder?: EvidenceHolder;
  readonly observedShelter?: string;
  readonly seekingFood?: string | null;
  /** The observer and the other diner reached the same food together. */
  readonly sharedArrival?: true;
}

/** How `perceiveWorldCognition` perceives: `seekingFood` attaches what relationships need. */
export interface PerceiveOptions {
  readonly seekingFood?: boolean;
  /** The events just past `events`, when they may end inside a trade: its settlement says it was one. */
  readonly following?: readonly PerceptionSourceEvent[];
}

/**
 * `foldWorldPerceptions` with learning: `perceiveWorldCognition` then `reviseWorldBeliefs`. After each
 * event's perceptions and episodes come the belief revisions those episodes cause, in episode order.
 * `beliefs.history` and the revisions made earlier in the fold are each belief's history; `revisions`
 * holds only the new ones. The relationship argument supplies the trust history for testimony and
 * enables relationship revisions when its policy is on. Pure.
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
  const relating = relationships?.policy.relationships === true;
  const perceived = perceive(stateBefore, events, perception, relating);
  const related = !relating
    ? []
    : reviseWorldRelationships(perceived.perceptions, {
        ...relationships,
        ownerDeaths: perceived.ownerDeaths,
      });
  const revised = reviseWorldBeliefs(
    perceived.perceptions,
    beliefs,
    relationships === undefined ||
      !perceived.perceptions.some(({ testimony }) => testimony !== undefined)
      ? undefined
      : {
          policy: relationships.policy,
          history: [
            ...relationships.history,
            ...relationshipDraftHistory(related, relationships.scope.timelineId),
          ],
        },
  );
  return {
    perceptions: revised.perceptions,
    revisions: revised.revisions,
    relationships: related,
    state: perceived.state,
  };
}

/**
 * The drafts `foldWorldPerceptions` gives, each episode carrying its firsthand evidence, read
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
): {
  readonly perceptions: PerceivedCognition[];
  readonly state: WorldState;
  readonly ownerDeaths: ReadonlyMap<string, RelationshipOwnerDeath>;
} {
  return perceive(stateBefore, events, perception, options.seekingFood === true, options.following);
}

function perceive(
  stateBefore: WorldState,
  events: readonly PerceptionSourceEvent[],
  perception: WorldPerceptionPolicy,
  seeking: boolean,
  following: readonly PerceptionSourceEvent[] = [],
): {
  readonly perceptions: PerceivedCognition[];
  readonly state: WorldState;
  readonly ownerDeaths: ReadonlyMap<string, RelationshipOwnerDeath>;
} {
  const declared = declaredActors(perception);
  const perceptions: PerceivedCognition[] = [];
  let state = stateBefore;
  const ownerDeaths = new Map<string, RelationshipOwnerDeath>();
  const agreed = agreedTransfers([...events, ...following]);
  for (const source of events) {
    const done = agreed.has(source.eventId)
      ? []
      : deedsOfEvent(state, source.kernelEvent, perception.ownership);
    const before = state;
    state = replayWorldEvents(state, [source.kernelEvent]);
    if (source.kernelEvent.type === "lifecycle.died")
      ownerDeaths.set(source.kernelEvent.payload.objectId, {
        simulationTime: cognitionTime(source.kernelEvent.simulationTime),
        sourceEventId: source.eventId,
        sourceRevision: Number(state.revision),
        commandId: source.commandId,
      });
    const perceived = perceiveWorldEvent(state, source, perception, declared, done, before);
    for (const entry of perceived.perceptions) {
      perceptions.push(withSeekingFood(state, entry, seeking, source.kernelEvent));
    }
    for (const entry of perceived.episodes) {
      const event = source.kernelEvent;
      const speakerId = event.attribution.effectiveActorId;
      if (
        (event.type === "social.told" || event.type === "social.taught") &&
        speakerId !== undefined
      ) {
        // Only full detail names the speaker: a recipient that caught less heard no claim.
        if (!decodeEpisodeRecorded(entry.draft.payload).participants.includes(speakerId)) {
          perceptions.push(entry);
          continue;
        }
        const { subjectId, relation, placeId } = event.payload;
        const deed = event.type === "social.told" ? event.payload.deed : undefined;
        const plan = event.type === "social.told" ? event.payload.plan : undefined;
        if (plan && !heardFully(perceived.perceptions, entry.draft.actorId)) {
          perceptions.push(entry);
          continue;
        }
        perceptions.push({
          ...entry,
          testimony: {
            speakerId,
            subjectId,
            relation,
            ...(placeId === undefined ? {} : { placeId }),
            ...(deed === undefined ? {} : { deed }),
            ...(plan === undefined ? {} : { plan }),
          },
        });
      } else if (event.type === "belief.acted") {
        const whereabouts = whereaboutsEvidence(
          decodeEpisodeRecorded(entry.draft.payload),
          entry.draft.actorId,
          event.payload,
        );
        perceptions.push({ ...entry, ...(whereabouts.length === 0 ? {} : { whereabouts }) });
      } else {
        const episode = decodeEpisodeRecorded(entry.draft.payload);
        const owner = entry.draft.actorId;
        const holder = holderOf(
          state,
          episode,
          owner,
          event.type === "social.demonstrated" ? event.payload.objectId : undefined,
        );
        const observedShelter =
          perceived.shelterVisit?.actorId === owner ? perceived.shelterVisit.shelterId : undefined;
        perceptions.push({
          ...entry,
          ...(holder === undefined ? {} : { holder }),
          ...(observedShelter === undefined ? {} : { observedShelter }),
        });
      }
    }
  }
  return { perceptions, state, ownerDeaths };
}

/** Contact with a hot thing can leave the same relationship evidence as other acts. */
export function perceiveVisitorElements(
  state: WorldState,
  source: Parameters<typeof perceiveElements>[1],
  policy: WorldPerceptionPolicy,
  options: PerceiveOptions,
): PerceivedCognition[] {
  const { perceptions, episodes } = perceiveElements(state, source, policy);
  return [
    ...perceptions.map((entry) => withSeekingFood(state, entry, options.seekingFood === true)),
    ...episodes,
  ];
}

/**
 * A visitor has no physical actor pose. The event originates at the object they used or played,
 * heard by default or seen when `source.modality` is "sight".
 */
export function perceiveVisitorUse(
  state: WorldState,
  source: UseSource,
  policy: WorldPerceptionPolicy,
  options: PerceiveOptions = {},
): PerceivedCognition[] {
  const { perceptions, episodes } = perceiveWorldEvent(
    state,
    source,
    policy,
    declaredActors(policy),
  );
  return [
    ...perceptions.map((entry) => withSeekingFood(state, entry, options.seekingFood === true)),
    ...episodes,
  ];
}

/** A visitor's act that did one deed or more. A visitor is a person of the world with no body in it. */
export interface VisitorDeedSource extends UseSource {
  readonly withoutSight?: readonly string[] | undefined;
  readonly withoutHearing?: readonly string[] | undefined;
  readonly deeds: readonly DoneDeed[];
  /** Whether the room was lit enough to see it done. */
  readonly lit: boolean;
  /** Whether it was loud enough to hear, as a use is; a hand closing on a thing is not. */
  readonly audible: boolean;
}

/**
 * A visitor's deeds as those about it took it in: seen in the light, and heard by whoever did not
 * see it. Each observer perceives the event once, by the better of the two senses.
 */
export function perceiveVisitorDeed(
  state: WorldState,
  { deeds, lit, audible, withoutSight, withoutHearing, ...source }: VisitorDeedSource,
  policy: WorldPerceptionPolicy,
  options: PerceiveOptions = {},
): PerceivedCognition[] {
  const declared = declaredActors(policy);
  const by = (modality: "sight" | "sound") => {
    const excluded = modality === "sight" ? withoutSight : withoutHearing;
    if (!excluded)
      return perceiveWorldEvent(state, { ...source, modality }, policy, declared, deeds);
    const absent = new Set<string>(excluded);
    const able = { has: (id: string) => declared.has(id) && !absent.has(id) };
    return perceiveWorldEvent(state, { ...source, modality }, policy, able, deeds);
  };
  const heard = audible ? by("sound") : { perceptions: [], episodes: [] };
  const seen = lit ? by("sight") : { perceptions: [], episodes: [] };
  const eyes = new Set(
    seen.perceptions
      .filter(({ draft }) => draft.payload.detailLevel !== "none")
      .map(({ draft }) => draft.actorId),
  );
  const ears = new Set(heard.perceptions.map(({ draft }) => draft.actorId));
  const both = <T extends RecordedPerception>(saw: readonly T[], heardIt: readonly T[]): T[] =>
    [
      ...saw.filter(({ draft: { actorId } }) => eyes.has(actorId) || !ears.has(actorId)),
      ...heardIt.filter(({ draft }) => !eyes.has(draft.actorId)),
    ].sort((left, right) => (left.draft.actorId < right.draft.actorId ? -1 : 1));
  return [
    ...both(seen.perceptions, heard.perceptions).map((entry) =>
      withSeekingFood(state, entry, options.seekingFood === true),
    ),
    ...both(seen.episodes, heard.episodes),
  ];
}

/**
 * A visitor's say, emote, whisper, sound or examination as its recorded observers took it in: detail
 * of the room they stood in, with no actor and only an examined thing as target, at `state`'s time.
 */
export function perceiveVisitorSpeech(
  state: WorldState,
  source: SpeechSource,
  policy: WorldPerceptionPolicy,
  options: PerceiveOptions = {},
): PerceivedCognition[] {
  const { perceptions, episodes } = perceiveRecordedSpeech(state, source, policy);
  return [
    ...perceptions.map((entry) => withSeekingFood(state, entry, options.seekingFood === true)),
    ...episodes.map((entry) => {
      const news = source.planNews;
      if (
        !news ||
        !planReportTimely(news.plan, state.simulationTime) ||
        !heardFully(perceptions, entry.draft.actorId)
      )
        return entry;
      return {
        ...entry,
        testimony: { ...news, relation: "plan" as const, subjectId: planIdOf(news.plan) },
      };
    }),
  ];
}

function heardFully(perceptions: readonly RecordedPerception[], listener: string): boolean {
  return perceptions.some(({ draft }) => {
    if (draft.actorId !== listener) return false;
    const heard = decodePerceptionRecorded(draft.payload);
    return heard.modality === "sound" && heard.detailLevel === "full";
  });
}

/** Keep the visitor's own sensory evidence when the same act ends an agreement or lights a room. */
export function withNotices(
  before: WorldState,
  state: WorldState,
  source: { eventId: string; commandId: string; type: string; payload?: unknown },
  policy: WorldPerceptionPolicy,
  options: PerceiveOptions,
  recorded: readonly PerceivedCognition[],
) {
  if (before === state) return recorded;
  const perceptions = recorded.filter((one) => one.draft.type === "PerceptionRecorded");
  const episodes = recorded.filter((one) => one.draft.type !== "PerceptionRecorded");
  if (before.waySupport !== state.waySupport)
    addWayNotices(before, state, source, policy, perceptions, episodes);
  addMarksInNewLight(before, state, source, policy, perceptions, episodes);
  if (before.deliveries !== state.deliveries) {
    const release =
      (source.payload as { fact?: { action?: string } } | undefined)?.fact?.action ===
      "delivery-release";
    addDeliveryNotices(before, state, source, release, policy, perceptions, episodes);
  }
  return [
    ...perceptions.map((one) => withSeekingFood(state, one, options.seekingFood === true)),
    ...episodes,
  ];
}

function withSeekingFood(
  state: WorldState,
  entry: RecordedPerception,
  seeking: boolean,
  event?: PerceptionSourceEvent["kernelEvent"],
): PerceivedCognition {
  if (!seeking || entry.draft.type !== "PerceptionRecorded") return entry;
  const observer = entry.draft.actorId;
  const seekingFood = seekingFoodOf(state, observer) ?? null;
  return {
    ...entry,
    seekingFood,
    ...(seekingFood !== null &&
      sharedArrival(state, observer, seekingFood, event) && { sharedArrival: true }),
  };
}

// The kernel emits simultaneous arrivals one diner at a time. Neither has visited
// the other or taken the other's meal merely by being processed first.
function sharedArrival(
  state: WorldState,
  observer: string,
  food: string,
  event: PerceptionSourceEvent["kernelEvent"] | undefined,
): boolean {
  const other =
    event?.type === "movement.completed"
      ? event.payload.objectId
      : event?.type === "resource.consumed" && event.payload.objectId === food
        ? event.payload.consumerId
        : undefined;
  if (other === undefined || other === observer || seekingFoodOf(state, other) !== food)
    return false;
  const arriving = (id: string) => {
    const movement = findEntity(state.entities, id)?.movement;
    return movement?.status === "completed"
      ? movement.endedAt === state.simulationTime
      : movement?.status === "active" &&
          movementCompletionTime(movement.segment) === state.simulationTime;
  };
  return arriving(observer) && arriving(other);
}

function seekingFoodOf(state: WorldState, actorId: string): string | undefined {
  const action = findEntity(state.entities, actorId)?.selectedAction;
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
  for (const { commandId, draft, seekingFood, sharedArrival } of perceived) {
    if (sharedArrival) continue;
    if (draft.type !== "PerceptionRecorded") continue;
    if (seekingFood === undefined)
      throw new RangeError(
        "relationship evidence needs each perception's seekingFood: perceive with { seekingFood: true }",
      );
    const perception = decodePerceptionRecorded(draft.payload);
    const evidence = relationshipEvidence(perception, seekingFood);
    if (
      evidence === undefined ||
      perception.sourceRevision >=
        (fold.ownerDeaths?.get(evidence.fromActorId)?.sourceRevision ?? Infinity)
    )
      continue;
    for (const type of RELATIONSHIP_TYPES) {
      if (evidence.kind !== "death" && fold.policy.evidence[evidence.kind][type] === 0) continue;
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
    const death = fold.ownerDeaths?.get(history.at(-1)?.payload.fromActorId ?? "");
    const cutoff = death?.simulationTime ?? fold.decayUntil;
    append(
      relationshipId,
      fold.decayCommandId,
      decayRelationship(history, Math.min(fold.decayUntil, cutoff), fold.policy, fold.scope),
    );
    if (death !== undefined) {
      const frozen = freezeRelationship(
        histories.get(relationshipId) ?? [],
        death,
        fold.policy,
        fold.scope,
      );
      if (frozen !== undefined) append(relationshipId, death.commandId, [frozen]);
    }
  }
  return drafts;
}

/**
 * The belief revisions the episodes in `perceived` cause, against `beliefs.history` and the revisions
 * made earlier in this call, then what each owner guesses from them by the pack's rules. For an actor
 * with rules (`guessRulesOf`), `beliefs.history` must hold the latest revision of its every belief.
 * Uses the supplied relationship history to weight testimony at the time of each statement. Needs no
 * world state. `perceptions` gives each event's revisions after its episodes. Pure.
 */
export function reviseWorldBeliefs(
  perceived: readonly PerceivedCognition[],
  beliefs: WorldBeliefFold,
  trust?: TestimonyTrust,
): { readonly perceptions: RecordedPerception[]; readonly revisions: BeliefHistoryRevision[] } {
  const histories = new Map<string, BeliefHistoryRevision[]>();
  for (const revision of [...beliefs.history].sort(
    (left, right) => left.payload.revision - right.payload.revision,
  )) {
    const history = histories.get(revision.payload.beliefId);
    if (history === undefined) histories.set(revision.payload.beliefId, [revision]);
    else history.push(revision);
  }
  // The beliefs of each actor that guesses, which its rules read.
  const guessing = new Map<string, Set<string>>();
  if (beliefs.policy.guesses !== undefined)
    for (const [beliefId, history] of histories) {
      const owner = history[0]!.payload.provenance.ownerActorId;
      if (guessRulesOf(beliefs.policy, owner).length === 0) continue;
      const own = guessing.get(owner);
      if (own === undefined) guessing.set(owner, new Set([beliefId]));
      else own.add(beliefId);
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
  for (const entry of perceived) {
    const { commandId, draft, holder, observedShelter, testimony, whereabouts } = entry;
    if (draft.type !== "EpisodeRecorded") {
      flush();
      perceptions.push({ commandId, draft });
      continue;
    }
    perceptions.push({ commandId, draft });
    const episode = decodeEpisodeRecorded(draft.payload);
    const owner = draft.actorId;
    let learned = false;
    const commit = (beliefId: string, revised: CognitiveEventDraft | undefined): void => {
      if (revised === undefined) return;
      const revision: BeliefHistoryRevision = {
        timelineId: beliefs.scope.timelineId,
        payload: revised.payload as unknown as BeliefRevisedPayload,
      };
      pending.push({ commandId, draft: revised });
      revisions.push(revision);
      histories.set(beliefId, [...(histories.get(beliefId) ?? []), revision]);
      learned = true;
      if (guessRulesOf(beliefs.policy, owner).length > 0)
        guessing.set(owner, (guessing.get(owner) ?? new Set()).add(beliefId));
    };
    if (testimony?.plan) {
      const proposition = propositionOf({ subject: testimony.subjectId, relation: "plan" }, owner);
      const id = beliefIdOf(beliefs.scope.worldId, owner, proposition);
      const history = histories.get(id) ?? [];
      const { speakerId, plan } = testimony;
      const speakerBelief = histories
        .get(beliefIdOf(beliefs.scope.worldId, speakerId, { ...proposition, object: speakerId }))
        ?.at(-1)?.payload;
      const relay = episode.sourceEventType === "social.told";
      if (
        relay &&
        (!speakerBelief ||
          !holdsPlan(speakerBelief, speakerId, plan, BigInt(episode.simulationTime)))
      )
        continue;
      if (!learningOn(beliefs.policy, owner)) continue;
      checkBeliefHistory(history, id);
      if (history.some(({ payload }) => payload.episodeId === episode.episodeId)) continue;
      const last = history.at(-1);
      const prior = last?.payload;
      const learned = learnPlan(
        prior?.plan && { status: prior.plan.status, confidence: prior.confidence },
        plan.status,
        beliefs.policy.testimonyConfidence,
        speakerTrust(testimony, episode, owner, beliefs.scope, trust),
        relay ? speakerBelief?.confidence : undefined,
      );
      if (!learned) continue;
      commit(
        id,
        beliefRevisionDraft(
          last,
          episode,
          owner,
          {
            proposition,
            plan: { ...plan, tellerId: speakerId },
            testimony: true,
            confidence: learned.confidence,
            status: "active",
            evidence: "supports",
          },
          beliefs.policy,
          beliefs.scope,
        ),
      );
      continue;
    }
    const told = testimony && toldDeed(testimony, episode, owner, beliefs, histories, trust);
    for (const deed of entry.deeds ?? (told === undefined ? [] : [told])) {
      const beliefId = beliefIdOf(
        beliefs.scope.worldId,
        owner,
        propositionOf({ subject: deed.deedId, relation: deed.kind }, owner),
      );
      commit(
        beliefId,
        reviseDeedBelief(
          histories.get(beliefId) ?? [],
          episode,
          owner,
          deed,
          beliefs.policy,
          beliefs.scope,
        ),
      );
    }
    const single =
      testimony === undefined
        ? episodeEvidence(episode, owner, holder, observedShelter)
        : testimonyEvidence(testimony, episode, owner, beliefs, histories, trust);
    for (const evidence of whereabouts ?? (single === undefined ? [] : [single])) {
      const beliefId = beliefIdOf(beliefs.scope.worldId, owner, propositionOf(evidence, owner));
      commit(
        beliefId,
        reviseBelief(
          histories.get(beliefId) ?? [],
          episode,
          owner,
          evidence,
          beliefs.policy,
          beliefs.scope,
        ),
      );
    }
    if (!learned) continue;
    const own = [...(guessing.get(owner) ?? [])].map((id) => histories.get(id)!.at(-1)!);
    for (const guess of reviseGuesses(own, episode, owner, beliefs.policy, beliefs.scope))
      commit((guess.payload as unknown as BeliefRevisedPayload).beliefId, guess);
  }
  flush();
  return { perceptions, revisions };
}

interface TestimonyTrust {
  readonly policy: RelationshipPolicy;
  readonly history: readonly RelationshipHistoryRevision[];
}

export function relationshipDraftHistory(
  drafts: readonly RecordedPerception[],
  timelineId: string,
): RelationshipHistoryRevision[] {
  return drafts.map(({ draft }) => ({
    timelineId,
    payload: draft.payload as unknown as RelationshipRevisedPayload,
  }));
}

/** How far `owner` trusts the speaker of `testimony` when it is said, in basis points. */
function speakerTrust(
  testimony: Testimony,
  episode: EpisodeRecordedPayload,
  owner: string,
  scope: BeliefScope,
  trust: TestimonyTrust | undefined,
): number {
  const { speakerId } = testimony;
  const relationship = relationshipIdOf(scope.worldId, owner, speakerId, "trust");
  const sourceRevision =
    testimony.sourceSequence ??
    episode.provenance.sources.find(({ kind }) => kind === "event")?.revision;
  const policy = trust?.policy ?? DEFAULT_RELATIONSHIP_POLICY;
  const edge = !relationshipsOn(policy, owner)
    ? undefined
    : trust?.history
        .filter(
          ({ payload }) =>
            payload.relationshipId === relationship &&
            payload.simulationTime <= episode.simulationTime &&
            (payload.provenance.sources.find(({ kind }) => kind === "event")?.revision ?? 0) <
              (sourceRevision ?? 0),
        )
        .sort((left, right) => right.payload.revision - left.payload.revision)[0];
  return edge === undefined
    ? startingTrust(policy, owner, speakerId)
    : relationshipMagnitude(edge.payload, episode.simulationTime, policy);
}

/** What `testimony` of a deed leaves its listener believing; undefined for any other. */
function toldDeed(
  testimony: Testimony,
  episode: EpisodeRecordedPayload,
  owner: string,
  beliefs: WorldBeliefFold,
  histories: ReadonlyMap<string, readonly BeliefHistoryRevision[]>,
  trust: TestimonyTrust | undefined,
): ObservedDeed | undefined {
  const { speakerId, subjectId, relation, deed } = testimony;
  if (deed === undefined || !isDeedKind(relation)) return undefined;
  const speakerBeliefId = beliefIdOf(
    beliefs.scope.worldId,
    speakerId,
    propositionOf({ subject: subjectId, relation }, speakerId),
  );
  return hearDeed(
    { speakerId, deedId: subjectId, kind: relation, claim: deed },
    episode.simulationTime,
    speakerTrust(testimony, episode, owner, beliefs.scope, trust),
    beliefs.policy.testimonyConfidence,
    histories.get(speakerBeliefId)?.at(-1)?.payload,
  );
}

function testimonyEvidence(
  testimony: Testimony,
  episode: EpisodeRecordedPayload,
  owner: string,
  beliefs: WorldBeliefFold,
  histories: ReadonlyMap<string, readonly BeliefHistoryRevision[]>,
  trust: TestimonyTrust | undefined,
): BeliefEvidenceInput | undefined {
  const { speakerId, subjectId, relation, placeId } = testimony;
  if (relation === "plan" || isDeedKind(relation)) return undefined;
  const { scope } = beliefs;
  const claim = {
    subject: subjectId,
    relation,
    ...(placeId === undefined ? {} : { placeId }),
  };
  const speakerBeliefId = beliefIdOf(scope.worldId, speakerId, propositionOf(claim, speakerId));
  const speakerBelief = histories.get(speakerBeliefId)?.at(-1)?.payload;
  const base =
    speakerBelief !== undefined &&
    (speakerBelief.provenance.epistemic === "hearsay" || speakerBelief.guess !== undefined)
      ? Math.min(beliefs.policy.testimonyConfidence, speakerBelief.confidence)
      : beliefs.policy.testimonyConfidence;
  return {
    ...claim,
    evidence: "supports",
    testimonyConfidence: Math.floor(
      (base * speakerTrust(testimony, episode, owner, scope, trust)) / 10000,
    ),
  };
}

function holderOf(
  state: WorldState,
  episode: EpisodeRecordedPayload,
  owner: string,
  demonstratedObjectId?: string,
): EvidenceHolder | undefined {
  for (const participant of episode.participants) {
    if (
      participant === owner ||
      (demonstratedObjectId !== undefined && participant !== demonstratedObjectId)
    )
      continue;
    const entity = findEntity(state.entities, participant);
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
  const byRef = (left: { readonly ref: string }, right: { readonly ref: string }) =>
    left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0;
  const learned = actorIds.map((actorId) => learnedCognition(actorId, beliefs, episodes, policy));
  const entries: LearnedEntry[] = learned.flatMap((cognition) => cognition.entries);
  const contradicted: LearnedEntry[] = learned.flatMap((cognition) => cognition.contradicted ?? []);
  const whereabouts = learned.flatMap((cognition) => cognition.whereabouts ?? []);
  const cognition: LearnedCognition = {
    schemaVersion: 1,
    source: "learned",
    entries: entries.sort(byRef),
    ...(policy.learning
      ? { assumedFreshness: policy.assumedFreshness, contradicted: contradicted.sort(byRef) }
      : {}),
    ...(whereabouts.length === 0 ? {} : { whereabouts: whereabouts.sort(byRef) }),
  };
  validateLearnedCognition(cognition);
  return cognition;
}
