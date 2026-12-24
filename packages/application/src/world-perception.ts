import type { CognitiveEventDraft } from "@clockgrove/contracts";
import {
  decodeBeliefRevised,
  decodeEpisodeRecorded,
  decodePerceptionRecorded,
  RELATIONSHIP_TYPES,
} from "@clockgrove/contracts";
import { createWorldState, type WorldEvent, type WorldState } from "@clockgrove/domain";
import {
  type BeliefHistoryRevision,
  type BeliefPolicy,
  beliefIdOf,
  cognitionHash,
  cognitionTime,
  episodeEvidence,
  learningOn,
  mediaModality,
  type PerceivedCognition,
  type PerceptionSourceEvent,
  perceiveVisitorSpeech,
  perceiveVisitorUse,
  perceiveWorldCognition,
  type RecordedPerception,
  type RelationshipHistoryRevision,
  type RelationshipOwnerDeath,
  type RelationshipPolicy,
  relationshipDraftHistory,
  relationshipEvidence,
  relationshipIdOf,
  reviseWorldBeliefs,
  reviseWorldRelationships,
  type SpeechSource,
  type WorldPerceptionPolicy,
} from "@clockgrove/kernel";

import {
  type BeliefCheckSubject,
  beliefCheckSubject,
  observedBelief,
} from "./belief-check-shadow.js";
import { decodeCanonicalNode } from "./canonical-node.js";
import {
  VISITOR_BROUGHT,
  VISITOR_COMMONS,
  VISITOR_MEDIA,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_SPEECH,
  VISITOR_USE,
  VISITOR_WITHDRAWN,
  WORLD_KERNEL_EVENT_TYPES,
} from "./event-registry.js";
import type { PhysicalPartitionReplayPorts } from "./partition-replay.js";
import { replayToSequence } from "./partition-replay.js";
import { PartitionStateIntegrityError, plainValue } from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import {
  placeScoredEpisodes,
  type RecordedSalience,
  type SalienceScoringCandidate,
  salienceScoringCandidates,
} from "./salience-scoring.js";
import type { PartitionSnapshotPorts } from "./snapshots.js";
import { replayBrought, replayWithdrawn } from "./visitor-bring.js";
import {
  decodeVisitorMedia,
  decodeVisitorSpeech,
  replayCommons,
  type VisitorMediaPayload,
} from "./visitor-command.js";
import { replayMobility } from "./visitor-mobility.js";
import { replayRecordedReferee, type VisitorRefereePayload } from "./visitor-referee.js";
import { replayRecordedUse, type VisitorUsePayload } from "./visitor-use.js";
import type { WorldPartitionScope } from "./world-command.js";

export {
  type BeliefPolicy,
  beliefPolicyOf,
  cognitionHash,
  foldWorldPerceptions,
  PERCEPTION_POLICY_TYPE,
  type PerceivedCognition,
  type PerceptionSourceEvent,
  perceiveWorldCognition,
  perceptionPolicyOf,
  type RecordedPerception,
  type RelationshipOwnerDeath,
  type RelationshipPolicy,
  relationshipPolicyOf,
  type WorldPerceptionPolicy,
  worldPerceptions,
} from "@clockgrove/kernel";

/** The recovery page: one replay page of events per pass (`REPLAY_PAGE` of partition replay). */
const RECOVERY_PAGE = 2_000n;
const KERNEL_EVENT_TYPES: ReadonlySet<string> = new Set(WORLD_KERNEL_EVENT_TYPES);
/** The most relationships one read takes of an actor (decided on issue 542). */
export const ACTOR_RELATIONSHIP_READ_LIMIT = 256;

/**
 * Where a batch of events ends: the simulation time the world stood at after its last event, and
 * the command that brought it there. Every known relationship decays up to that time, under that
 * command, as the scenario engine decays every edge at the end of each kernel call.
 */
export interface PerceptionBatchEnd {
  readonly ownerDeaths?: ReadonlyMap<string, RelationshipOwnerDeath>;
  readonly simulationTime: number;
  readonly commandId: string;
}

/**
 * What a committed command computed for its world: the declaration, the belief policy its actors
 * learn under (absent: no revisions), the relationship policy its actors relate under (absent: no
 * relationship revisions), and, unless the fold threw, the drafts, each episode with the holder it is
 * evidence about and, under a relationship policy, each perception with the food holder its observer
 * seeks, with where the command left the world (`end`).
 */
export interface WorldCommandPerceptions {
  readonly policy: WorldPerceptionPolicy;
  readonly beliefs?: BeliefPolicy;
  readonly relationships?: RelationshipPolicy;
  readonly perceptions?: readonly PerceivedCognition[];
  readonly end?: PerceptionBatchEnd;
}

/** A fork's immutable inherited cognition and its physical replay boundary. */
export interface PerceptionReplayBaseline {
  readonly parentTimelineId: string;
  readonly perceptionSequence: bigint;
  readonly state: WorldState;
  readonly coveredPartitionSequence: bigint;
  readonly drafts: readonly CognitiveEventDraft[];
  /** Canonical owner deaths omitted by the pinned perception cursor, without survivor testimony. */
  readonly ownerDeaths?: (
    through: bigint,
    after?: bigint,
  ) => ReadonlyMap<string, RelationshipOwnerDeath>;
  /** Private fold inputs at the cut for actors involved in this replay page. Never returned as the listener's drafts. */
  historyAtCut(
    beliefs: readonly { actorId: string; beliefId: string }[],
    relationships: readonly { actorId: string; relationshipId: string }[],
    from: number,
  ): Promise<{
    beliefs: readonly BeliefHistoryRevision[];
    relationships: readonly RelationshipHistoryRevision[];
  }>;
  replay(to: bigint): Promise<{ readonly state: WorldState }>;
  sources(from: bigint, to: bigint): Promise<readonly PhysicalSource[]>;
}

export type PerceptionReplayPorts = PhysicalPartitionReplayPorts &
  PartitionSnapshotPorts & {
    readonly guideReadings?: NonNullable<PerceptionStorePort["guideReadings"]>;
    readonly perceptionBaseline?: (
      authorization: RuntimeAuthorizationContext,
      scope: WorldPartitionScope,
      actorId?: string,
    ) => Promise<PerceptionReplayBaseline | undefined>;
  };

/** Where recorded perceptions and the per-partition cursor are kept. */
export interface PerceptionStorePort {
  guideReadings?(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    through: bigint,
    commandId: string,
  ): Promise<readonly PerceivedCognition[]>;
  cursor(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
  ): Promise<bigint | undefined>;
  /** Records the perceptions of events `(from, to]` when the cursor is `from`; `moved` otherwise. */
  record(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    from: bigint,
    to: bigint,
    perceptions: readonly RecordedPerception[],
  ): Promise<"recorded" | "moved">;
  /**
   * The latest stored revision of each named belief on the scope's timeline. The batch's episodes are
   * written in its own transaction, so no stored revision cites one: a pass that wrote one also moved
   * the cursor past the batch, whose record then answers "moved".
   */
  beliefHistory(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    beliefs: readonly { readonly actorId: string; readonly beliefId: string }[],
  ): Promise<readonly BeliefHistoryRevision[]>;
  /**
   * The stored history the relationship fold needs on the scope's timeline: for each edge the actors
   * hold (their current-relationship rows, at most `ACTOR_RELATIONSHIP_READ_LIMIT` per actor, by
   * relationship ID) and each named edge, its revisions from the last one before `from` (or from
   * revision 1), ascending. Read before the cursor is locked, as `beliefHistory` is.
   */
  relationshipHistory(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    request: {
      readonly actorIds: readonly string[];
      readonly touched: readonly { readonly actorId: string; readonly relationshipId: string }[];
      readonly from: number;
      readonly afterRelationshipId?: string;
    },
  ): Promise<readonly RelationshipHistoryRevision[]>;
}

/** The world's cognition policies a pass revises under; each absent one revises nothing. */
export interface WorldCognitionPolicies {
  readonly beliefs?: BeliefPolicy;
  readonly relationships?: RelationshipPolicy;
  readonly observeBeliefChecks?: boolean;
  /** Return the batch's perceptions the decision model may score (`salienceScoringCandidates`). */
  readonly observeSalience?: boolean;
}

interface RevisedBatch {
  readonly drafts: readonly RecordedPerception[];
  readonly beliefChecks?: readonly BeliefCheckSubject[];
}

/**
 * The drafts a batch records: its perceptions and episodes, and, under a belief policy, the revisions
 * its episodes cause against the stored history of the beliefs they bear on (`reviseWorldBeliefs`),
 * then, under a relationship policy with relationships on and a known `end`, the relationship
 * revisions its perceptions cause and every known edge's decay up to `end`
 * (`reviseWorldRelationships`). Histories are read before the cursor is locked; a pass that wrote
 * revisions in between also moved the cursor, so this batch's record answers "moved" and writes
 * nothing.
 */
function mergeGuideReadings(
  world: readonly PerceivedCognition[],
  guides: readonly PerceivedCognition[],
): PerceivedCognition[] {
  const sequence = ({ draft, sourceSequence }: PerceivedCognition): number =>
    sourceSequence ??
    Number(
      (draft.payload.provenance as { sources: { kind: string; revision: number }[] }).sources.find(
        ({ kind }) => kind === "event",
      )?.revision ?? 0,
    );
  return [...guides, ...world].sort((a, b) => sequence(a) - sequence(b));
}

async function withRevisions(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  policy: WorldPerceptionPolicy,
  perceived: readonly PerceivedCognition[],
  cognition: WorldCognitionPolicies,
  end: PerceptionBatchEnd | undefined,
  store: PerceptionStorePort,
): Promise<RevisedBatch> {
  const relationships = cognition.relationships;
  const related =
    relationships?.relationships === true && end !== undefined
      ? await relationshipRevisions(
          authorization,
          scope,
          policy,
          perceived,
          relationships,
          end,
          store,
        )
      : undefined;
  const batch = await withBeliefRevisions(
    authorization,
    scope,
    perceived,
    cognition.beliefs,
    store,
    cognition.observeBeliefChecks === true,
    relationships === undefined || !perceived.some(({ testimony }) => testimony !== undefined)
      ? undefined
      : {
          policy: relationships,
          history:
            related === undefined
              ? []
              : [...related.history, ...relationshipDraftHistory(related.drafts, scope.timelineId)],
        },
  );
  return related === undefined ? batch : { ...batch, drafts: [...batch.drafts, ...related.drafts] };
}

function beliefInputs(
  scope: WorldPartitionScope,
  perceived: readonly PerceivedCognition[],
  beliefs: BeliefPolicy,
  observe: boolean,
) {
  const touched = new Map<string, { actorId: string; beliefId: string }>();
  const observations: { entry: PerceivedCognition; beliefId: string; episodeId: string }[] = [];
  for (const entry of perceived) {
    const { draft, holder, observedShelter, testimony } = entry;
    if (draft.type !== "EpisodeRecorded") continue;
    const episode = decodeEpisodeRecorded(draft.payload);
    const evidence =
      testimony === undefined
        ? episodeEvidence(episode, draft.actorId, holder, observedShelter)
        : { subject: testimony.subjectId, relation: testimony.relation };
    if (testimony !== undefined) {
      const beliefId = beliefIdOf(scope.worldId, testimony.speakerId, {
        subject: testimony.subjectId,
        relation: testimony.relation,
        object: testimony.speakerId,
      });
      touched.set(beliefId, { actorId: testimony.speakerId, beliefId });
    }
    const observed =
      observe && learningOn(beliefs, draft.actorId) ? observedBelief(entry) : undefined;
    const proposition =
      observed ??
      (evidence === undefined
        ? undefined
        : {
            subject: evidence.subject,
            relation: evidence.relation,
            object: draft.actorId,
          });
    if (proposition === undefined) continue;
    const beliefId = beliefIdOf(scope.worldId, draft.actorId, proposition);
    touched.set(beliefId, { actorId: draft.actorId, beliefId });
    if (observed !== undefined)
      observations.push({ entry, beliefId, episodeId: episode.episodeId });
  }
  return { touched: [...touched.values()], observations };
}

async function withBeliefRevisions(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  perceived: readonly PerceivedCognition[],
  beliefs: BeliefPolicy | undefined,
  store: PerceptionStorePort,
  observe: boolean,
  trust: Parameters<typeof reviseWorldBeliefs>[2],
): Promise<RevisedBatch> {
  if (beliefs === undefined)
    return { drafts: perceived.map(({ commandId, draft }) => ({ commandId, draft })) };
  const { touched, observations } = beliefInputs(scope, perceived, beliefs, observe);
  const history =
    touched.length === 0 ? [] : await store.beliefHistory(authorization, scope, touched);
  const folded = reviseWorldBeliefs(
    perceived,
    { policy: beliefs, scope: { worldId: scope.worldId, timelineId: scope.timelineId }, history },
    trust,
  );
  if (observations.length === 0) return { drafts: folded.perceptions };
  const before = new Map(history.map(({ payload }) => [payload.beliefId, payload]));
  const after = new Map(folded.revisions.map(({ payload }) => [payload.episodeId, payload]));
  const checks: BeliefCheckSubject[] = [];
  for (const { entry, beliefId, episodeId } of observations) {
    const previous = before.get(beliefId);
    const revised = after.get(episodeId);
    if (previous !== undefined && previous.episodeId !== episodeId)
      checks.push(beliefCheckSubject(scope.worldId, scope.timelineId, entry, previous, revised));
    if (revised !== undefined) before.set(beliefId, revised);
  }
  return { drafts: folded.perceptions, beliefChecks: checks };
}

function relationshipInputs(
  scope: WorldPartitionScope,
  perceived: readonly PerceivedCognition[],
  relationships: RelationshipPolicy,
  from: number,
) {
  const touched = new Map<string, { actorId: string; relationshipId: string }>();

  for (const { draft, seekingFood, testimony } of perceived) {
    if (testimony !== undefined) {
      const relationshipId = relationshipIdOf(
        scope.worldId,
        draft.actorId,
        testimony.speakerId,
        "trust",
      );
      touched.set(relationshipId, { actorId: draft.actorId, relationshipId });
      from = Math.min(from, cognitionTime(draft.simulationTime));
    }
    if (draft.type !== "PerceptionRecorded" || seekingFood === undefined) continue;
    const evidence = relationshipEvidence(decodePerceptionRecorded(draft.payload), seekingFood);
    if (evidence === undefined) continue;
    if (evidence.simulationTime < from) from = evidence.simulationTime;
    for (const type of RELATIONSHIP_TYPES) {
      if (evidence.kind !== "death" && relationships.evidence[evidence.kind][type] === 0) continue;
      const relationshipId = relationshipIdOf(
        scope.worldId,
        evidence.fromActorId,
        evidence.toActorId,
        type,
      );
      touched.set(relationshipId, { actorId: evidence.fromActorId, relationshipId });
    }
  }
  return { touched: [...touched.values()], from };
}

/**
 * The relationship revisions of a batch against the stored history of every edge the declared
 * actors hold and every edge its evidence bears on, from the last revision before the batch's
 * earliest evidence (so a redelivered or reordered perception finds the revision that already cites
 * it, and makes nothing).
 */
async function relationshipRevisions(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  policy: WorldPerceptionPolicy,
  perceived: readonly PerceivedCognition[],
  relationships: RelationshipPolicy,
  end: PerceptionBatchEnd,
  store: PerceptionStorePort,
): Promise<{
  readonly drafts: RecordedPerception[];
  readonly history: readonly RelationshipHistoryRevision[];
}> {
  const { touched, from } = relationshipInputs(scope, perceived, relationships, end.simulationTime);
  const history = [
    ...(await store.relationshipHistory(authorization, scope, {
      actorIds: policy.actors.filter((actorId) => !end.ownerDeaths?.has(actorId)),
      touched: touched.filter((edge) => !end.ownerDeaths?.has(edge.actorId)),
      from,
    })),
  ];
  // Death freezes every retained edge, including edges outside the ordinary read ceiling.
  for (const actorId of end.ownerDeaths?.keys() ?? []) {
    let afterRelationshipId: string | undefined;
    for (;;) {
      const page = await store.relationshipHistory(authorization, scope, {
        actorIds: [actorId],
        touched: [],
        from,
        ...(afterRelationshipId === undefined ? {} : { afterRelationshipId }),
      });
      if (page.length === 0) break;
      history.push(...page);
      afterRelationshipId = page[page.length - 1]!.payload.relationshipId;
    }
  }
  const drafts = reviseWorldRelationships(
    perceived.filter(({ draft }) => draft.payload.sourceEventType !== "guide.read"),
    {
      policy: relationships,
      scope: { worldId: scope.worldId, timelineId: scope.timelineId },
      history,
      ...(end.ownerDeaths === undefined ? {} : { ownerDeaths: end.ownerDeaths }),
      decayUntil: end.simulationTime,
      decayCommandId: end.commandId,
    },
  );
  return { drafts, history };
}

/**
 * Rebuilds one actor's perceptions and episodes from the partition's journal alone: replays from the
 * partition's birth and perceives every kernel event through `through` (a partition sequence, such as
 * the perception cursor), one replay page at a time. Under a belief policy the actor's belief
 * revisions are rebuilt too (`reviseWorldBeliefs`), and under a relationship policy with
 * relationships on its relationship revisions (`reviseWorldRelationships`), every known edge decaying
 * up to the end of each page; a page's relationship revisions follow its other drafts. With
 * `recordedSalience` (`recordedSalienceScores` of the actor's stored stream), the perceptions the
 * model scored re-form their episodes from the recorded scores, with no model call, each where it
 * was stored (`placeScoredEpisodes`). Answers the actor's drafts, each once, and their
 * `cognitionHash`.
 */
export async function rebuildActorCognition(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  policy: WorldPerceptionPolicy,
  actorId: string,
  through: bigint,
  ports: PerceptionReplayPorts,
  beliefs?: BeliefPolicy,
  relationships?: RelationshipPolicy,
  recordedSalience?: ReadonlyMap<string, RecordedSalience>,
): Promise<{ readonly drafts: readonly CognitiveEventDraft[]; readonly cognitionHash: string }> {
  const committed = await ports.snapshots.readCommitted(authorization, scope);
  if (committed === undefined) throw new Error("partition has no committed state");
  const partition = {
    tenantId: scope.tenantId,
    timelineId: scope.timelineId,
    partitionId: scope.partitionId,
  };
  const baseline = await ports.perceptionBaseline?.(authorization, scope, actorId);
  if (baseline !== undefined && through < baseline.perceptionSequence)
    throw new RangeError("cognition replay precedes the fork perception cut");
  let { state } =
    baseline ??
    (await replayToSequence(authorization, scope, 0n, committed.packContentHash, ports));
  const foldScope = { worldId: scope.worldId, timelineId: scope.timelineId };
  const relating = relationships?.relationships === true ? relationships : undefined;
  const inherited = baseline?.drafts ?? [];
  const drafts = inherited.filter((draft) => draft.actorId === actorId);
  const seen = new Set(drafts.map((draft) => draft.eventId));
  const history: BeliefHistoryRevision[] = inherited
    .filter((draft) => draft.type === "BeliefRevised")
    .map((draft) => ({
      timelineId: baseline!.parentTimelineId,
      payload: decodeBeliefRevised(draft.payload),
    }));
  const relationshipHistory = relationshipDraftHistory(
    inherited
      .filter((draft) => draft.type === "RelationshipRevised")
      .map((draft) => ({ commandId: "inherited", draft })),
    baseline?.parentTimelineId ?? scope.timelineId,
  );
  const inheritedDeaths = baseline?.ownerDeaths?.(through);
  if (relating !== undefined && inheritedDeaths !== undefined && inheritedDeaths.size > 0) {
    const frozen = reviseWorldRelationships([], {
      policy: relating,
      scope: foldScope,
      history: relationshipHistory,
      ownerDeaths: inheritedDeaths,
      decayUntil: cognitionTime(state.simulationTime),
      decayCommandId: inheritedDeaths.values().next().value!.commandId,
    });
    relationshipHistory.push(...relationshipDraftHistory(frozen, scope.timelineId));
    for (const { draft } of frozen) {
      if (draft.actorId !== actorId || seen.has(draft.eventId)) continue;
      seen.add(draft.eventId);
      drafts.push(draft);
    }
  }
  const readBeliefs = new Set<string>();
  const readRelationships = new Set<string>();
  for (
    let from = (baseline?.coveredPartitionSequence ?? 0n) + 1n;
    from <= through;
    from += RECOVERY_PAGE
  ) {
    const to = from + RECOVERY_PAGE - 1n < through ? from + RECOVERY_PAGE - 1n : through;
    const sources =
      baseline === undefined
        ? physicalSources(await ports.events.readPartition(partition, { from, to }))
        : await baseline.sources(from, to);
    const perceived = perceivePage(state, sources, policy, {
      seekingFood: relating !== undefined,
    });
    state = perceived.state;
    const { last } = perceived;
    // Replaying an actor's hearsay can depend on another actor's hearsay or trust earlier
    // in the suffix. Seed each encountered non-listener input from its own manifest head
    // before the page can revise it. Only the requested actor's drafts go into the result.
    if (baseline !== undefined && last !== undefined && beliefs !== undefined) {
      const neededBeliefs = beliefInputs(
        scope,
        perceived.perceptions,
        beliefs,
        false,
      ).touched.filter((key) => key.actorId !== actorId && !readBeliefs.has(key.beliefId));
      const edges =
        relating === undefined
          ? { touched: [], from: cognitionTime(state.simulationTime) }
          : relationshipInputs(
              scope,
              perceived.perceptions,
              relating,
              cognitionTime(state.simulationTime),
            );
      const neededEdges = edges.touched.filter(
        (key) => key.actorId !== actorId && !readRelationships.has(key.relationshipId),
      );
      if (neededBeliefs.length || neededEdges.length) {
        const prior = await baseline.historyAtCut(neededBeliefs, neededEdges, edges.from);
        history.push(...prior.beliefs);
        relationshipHistory.push(...prior.relationships);
        for (const key of neededBeliefs) readBeliefs.add(key.beliefId);
        for (const key of neededEdges) readRelationships.add(key.relationshipId);
      }
    }
    const related =
      relating === undefined || last === undefined
        ? []
        : reviseWorldRelationships(perceived.perceptions, {
            policy: relating,
            scope: foldScope,
            history: relationshipHistory,
            ownerDeaths: perceived.ownerDeaths,
            decayUntil: cognitionTime(state.simulationTime),
            decayCommandId: last.commandId,
          });
    relationshipHistory.push(...relationshipDraftHistory(related, scope.timelineId));
    const guides =
      last === undefined
        ? []
        : ((await ports.guideReadings?.(authorization, scope, to, last.commandId)) ?? []);
    const learned = mergeGuideReadings(
      perceived.perceptions,
      guides.filter(
        ({ sourceSequence }) => sourceSequence !== undefined && sourceSequence >= Number(from),
      ),
    );
    let folded: RecordedPerception[];
    if (beliefs === undefined)
      folded = learned.map(({ commandId, draft }) => ({ commandId, draft }));
    else {
      const revised = reviseWorldBeliefs(
        learned,
        { policy: beliefs, scope: foldScope, history },
        relationships === undefined
          ? undefined
          : { policy: relationships, history: relationshipHistory },
      );
      history.push(...revised.revisions);
      folded = revised.perceptions;
    }
    folded.push(...related);
    for (const { draft } of folded) {
      if (draft.actorId !== actorId || seen.has(draft.eventId)) continue;
      seen.add(draft.eventId);
      drafts.push(draft);
    }
  }
  const rebuilt =
    recordedSalience === undefined ? drafts : placeScoredEpisodes(drafts, recordedSalience);
  return { drafts: rebuilt, cognitionHash: cognitionHash(rebuilt) };
}

type PhysicalSource =
  | PerceptionSourceEvent
  | { readonly mobility: unknown }
  | { readonly commons: unknown }
  | { readonly brought: unknown }
  | { readonly withdrawn: unknown }
  | {
      readonly referee: VisitorRefereePayload["effect"];
      readonly eventId: string;
      readonly commandId: string;
    }
  | { readonly use: VisitorUsePayload; readonly eventId: string; readonly commandId: string }
  | {
      readonly media: VisitorMediaPayload;
      readonly eventId: string;
      readonly commandId: string;
      /** The recorded event's time: live perception was evaluated there. */
      readonly simulationTime: bigint;
    }
  | { readonly speech: SpeechSource; readonly simulationTime: bigint };

/**
 * Who perceives a visitor's say, emote or whisper to a character: each recorded witness, by ear for a say
 * and by eye otherwise, and a character whisper's recipient by ear unless it is recorded unheard. A
 * whisper to a persona has none.
 */
export function visitorSpeechSource(
  speech: {
    readonly kind: string;
    readonly spaceId: string;
    readonly witnesses: readonly string[];
    readonly recipientActorId?: string;
    readonly recipientUnheard?: true;
  },
  eventId: string,
  commandId: string,
): SpeechSource {
  const modality = speech.kind === "say" ? "sound" : "sight";
  const recipient = speech.recipientActorId;
  // A persona whisper records no witnesses; a character whisper's witnesses are onlookers.
  const observers: SpeechSource["observers"][number][] = speech.witnesses.map((observerId) => ({
    observerId,
    modality,
    reasonCode: "space-contents",
  }));
  // An unheard recipient caught no words; it is among the witnesses when it saw the whisper.
  if (recipient !== undefined && speech.recipientUnheard !== true)
    observers.unshift({ observerId: recipient, modality: "sound", reasonCode: "direct-target" });
  return { eventId, commandId, spaceId: speech.spaceId, observers };
}

export function physicalSources(
  page: readonly {
    readonly eventId: string;
    readonly commandId?: string;
    readonly type: string;
    readonly privacyClass?: string;
    readonly payload?: unknown;
    readonly simulationTime?: bigint | string;
  }[],
): PhysicalSource[] {
  const sources: PhysicalSource[] = [];
  for (const event of page) {
    if (event.commandId === undefined) continue;
    if (event.type === VISITOR_MOBILITY) sources.push({ mobility: event.payload });
    else if (event.type === VISITOR_COMMONS) sources.push({ commons: event.payload });
    else if (event.type === VISITOR_BROUGHT) sources.push({ brought: event.payload });
    else if (event.type === VISITOR_WITHDRAWN) sources.push({ withdrawn: event.payload });
    else if (event.type === VISITOR_REFEREE && event.privacyClass === "public_scene")
      sources.push({
        referee: (event.payload as VisitorRefereePayload).effect,
        eventId: event.eventId,
        commandId: event.commandId,
      });
    else if (event.type === VISITOR_USE)
      sources.push({
        use: event.payload as VisitorUsePayload,
        eventId: event.eventId,
        commandId: event.commandId,
      });
    else if (event.type === VISITOR_MEDIA) {
      if (event.simulationTime === undefined)
        throw new PartitionStateIntegrityError("malformed-document");
      sources.push({
        media: decodeVisitorMedia(event),
        eventId: event.eventId,
        commandId: event.commandId,
        simulationTime: BigInt(event.simulationTime),
      });
    } else if (VISITOR_SPEECH === event.type) {
      if (event.simulationTime === undefined)
        throw new PartitionStateIntegrityError("malformed-document");
      sources.push({
        speech: visitorSpeechSource(decodeVisitorSpeech(event), event.eventId, event.commandId),
        simulationTime: BigInt(event.simulationTime),
      });
    } else if (KERNEL_EVENT_TYPES.has(event.type))
      sources.push({
        eventId: event.eventId,
        commandId: event.commandId,
        kernelEvent: plainValue(
          decodeCanonicalNode((event.payload as { kernelEvent: never }).kernelEvent),
        ) as WorldEvent,
      });
  }
  return sources;
}

export function perceivePage(
  initial: WorldState,
  sources: readonly PhysicalSource[],
  policy: WorldPerceptionPolicy,
  options: { seekingFood: boolean },
) {
  let state = initial;
  let last: { readonly commandId: string } | undefined;
  const perceptions: PerceivedCognition[] = [];
  const ownerDeaths = new Map<string, RelationshipOwnerDeath>();
  const pending: PerceptionSourceEvent[] = [];
  function flush() {
    if (!pending.length) return;
    const folded = perceiveWorldCognition(state, pending, policy, options);
    state = folded.state;
    perceptions.push(...folded.perceptions);
    for (const [id, death] of folded.ownerDeaths) ownerDeaths.set(id, death);
    pending.length = 0;
  }
  for (const source of sources) {
    if ("mobility" in source) {
      flush();
      state = replayMobility(state, source.mobility);
    } else if ("commons" in source) {
      flush();
      state = replayCommons(state, source.commons);
    } else if ("brought" in source) {
      flush();
      state = replayBrought(state, source.brought);
    } else if ("withdrawn" in source) {
      flush();
      state = replayWithdrawn(state, source.withdrawn);
    } else if ("use" in source || "referee" in source) {
      flush();
      state =
        "use" in source
          ? replayRecordedUse(state, source.use)
          : replayRecordedReferee(state, source.referee);
      const use = "use" in source ? source.use : source.referee.transition;
      if (!use) continue;
      perceptions.push(
        ...perceiveVisitorUse(
          state,
          {
            commandId: source.commandId,
            eventId: source.eventId,
            targetId: use.targetId,
            spaceId: use.spaceId,
          },
          policy,
          options,
        ),
      );
      last = source;
    } else if ("media" in source || "speech" in source) {
      flush();
      // Perceive at the recorded event's time, as live did, without advancing physical state.
      if (source.simulationTime < state.simulationTime)
        throw new PartitionStateIntegrityError("revision-mismatch");
      const at = createWorldState({
        ...state,
        simulationTime: source.simulationTime as WorldState["simulationTime"],
      });
      if ("speech" in source) {
        perceptions.push(...perceiveVisitorSpeech(at, source.speech, policy, options));
        last = source.speech;
        continue;
      }
      const { objectId, spaceId, kind } = source.media;
      perceptions.push(
        ...perceiveVisitorUse(
          at,
          {
            commandId: source.commandId,
            eventId: source.eventId,
            targetId: objectId,
            spaceId,
            type: VISITOR_MEDIA,
            modality: mediaModality(kind),
          },
          policy,
          options,
        ),
      );
      last = source;
    } else {
      pending.push(source);
      last = source;
    }
  }
  flush();
  return { state, perceptions, ownerDeaths, last };
}

export type RecordWorldPerceptionsPorts = {
  readonly store: PerceptionStorePort;
} & PerceptionReplayPorts;

/**
 * Records the perceptions of a committed command, or catches the partition's perceptions up, in one
 * write. A live batch is recorded only when the cursor stands where it starts; otherwise one page of
 * the gap (`RECOVERY_PAGE` events) is replayed from the cursor and folded through `perceiveWorldCognition`.
 * Rebuilding the state at the cursor replays from the partition's latest snapshot, as every replay of
 * a partition does. A concurrent writer that moved the cursor is not retried: the cursor it left is
 * returned. `trailing` is true when the cursor still stands before the live batch's end (or, with no
 * live batch, before the head), so the caller schedules one more pass; `progressed` is false when the
 * pass moved nothing, so a caller that would only spin stops. `recorded` counts the perceptions this
 * pass wrote: a pass that moved the cursor over events nobody perceived records none. Under a belief
 * policy (`cognition.beliefs`) the batch's belief revisions, and under a relationship policy with
 * relationships on (`cognition.relationships`) its relationship revisions and every known edge's
 * decay up to the batch's end, are recorded with its perceptions and episodes, in the same write and
 * under the same cursor: there is no second cursor.
 */
export async function recordWorldPerceptions(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  policy: WorldPerceptionPolicy,
  live:
    | {
        readonly from: bigint;
        readonly to: bigint;
        readonly perceptions?: readonly PerceivedCognition[];
        readonly end?: PerceptionBatchEnd;
      }
    | undefined,
  ports: RecordWorldPerceptionsPorts,
  cognition: WorldCognitionPolicies = {},
): Promise<{
  readonly recordedThrough: bigint;
  readonly recovered: number;
  readonly recorded: number;
  readonly trailing: boolean;
  readonly progressed: boolean;
  /** The actors whose learned cognition the pass changed, when it changed any. */
  readonly learned?: readonly string[];
  readonly beliefChecks?: readonly BeliefCheckSubject[];
  readonly salienceCandidates?: readonly SalienceScoringCandidate[];
}> {
  const { store } = ports;
  const partition = {
    tenantId: scope.tenantId,
    timelineId: scope.timelineId,
    partitionId: scope.partitionId,
  };
  const cursor = (await store.cursor(authorization, scope)) ?? 0n;
  const settled = async (progressed: boolean, recovered = 0) => {
    const through = (await store.cursor(authorization, scope)) ?? 0n;
    return {
      recordedThrough: through,
      recovered,
      recorded: 0,
      progressed: progressed || through > cursor,
      trailing: through < (live?.to ?? through),
    };
  };
  const baseline = await ports.perceptionBaseline?.(authorization, scope);
  if (live !== undefined) {
    // A page ending at the fork head has not crossed the first branch command's
    // authority cutoff yet. Recover that command before accepting its live batch.
    const inheritedFreeze = (baseline?.ownerDeaths?.(live.to, cursor).size ?? 0) > 0;
    if (live.perceptions !== undefined && cursor === live.from && !inheritedFreeze) {
      const batch = await withRevisions(
        authorization,
        scope,
        policy,
        mergeGuideReadings(
          live.perceptions,
          (await store.guideReadings?.(
            authorization,
            scope,
            live.to,
            live.end?.commandId ?? live.perceptions[0]?.commandId ?? "",
          )) ?? [],
        ),
        cognition,
        live.end,
        store,
      );
      if ((await store.record(authorization, scope, live.from, live.to, batch.drafts)) === "moved")
        return settled(false);
      return {
        recordedThrough: live.to,
        recovered: 0,
        recorded: batch.drafts.length,
        trailing: false,
        progressed: true,
        ...learnedOf(batch.drafts),
        ...(batch.beliefChecks === undefined ? {} : { beliefChecks: batch.beliefChecks }),
        ...salienceOf(batch, cognition),
      };
    }
    if (cursor >= live.to)
      return {
        recordedThrough: cursor,
        recovered: 0,
        recorded: 0,
        trailing: false,
        progressed: false,
      };
  }
  const committed = await ports.snapshots.readCommitted(authorization, scope);
  if (committed === undefined)
    return {
      recordedThrough: cursor,
      recovered: 0,
      recorded: 0,
      trailing: false,
      progressed: false,
    };
  const head = committed.coveredPartitionSequence;
  const target = head < cursor + RECOVERY_PAGE ? head : cursor + RECOVERY_PAGE;
  if (target <= cursor)
    return {
      recordedThrough: cursor,
      recovered: 0,
      recorded: 0,
      trailing: false,
      progressed: false,
    };
  const start =
    baseline === undefined
      ? await replayToSequence(authorization, scope, cursor, committed.packContentHash, ports)
      : await baseline.replay(cursor);
  const sources =
    baseline === undefined
      ? physicalSources(
          await ports.events.readPartition(partition, { from: cursor + 1n, to: target }),
        )
      : await baseline.sources(cursor + 1n, target);
  const perceived = perceivePage(start.state, sources, policy, {
    seekingFood: cognition.relationships?.relationships === true,
  });
  const { last } = perceived;
  const ownerDeaths = new Map([
    // Inherited freezes run only on the page crossing their branch authority cutoff.
    ...(baseline?.ownerDeaths?.(target, cursor) ?? []),
    ...perceived.ownerDeaths,
  ]);
  const inheritedDeath = ownerDeaths.values().next().value;
  const batch = await withRevisions(
    authorization,
    scope,
    policy,
    mergeGuideReadings(
      perceived.perceptions,
      last === undefined
        ? []
        : ((await store.guideReadings?.(authorization, scope, target, last.commandId)) ?? []),
    ),
    cognition,
    last === undefined &&
      (inheritedDeath === undefined ||
        (baseline !== undefined && target < baseline.coveredPartitionSequence))
      ? undefined
      : {
          simulationTime: cognitionTime(perceived.state.simulationTime),
          commandId: last?.commandId ?? inheritedDeath!.commandId,
          ownerDeaths,
        },
    store,
  );
  if ((await store.record(authorization, scope, cursor, target, batch.drafts)) === "moved")
    return settled(false);
  return {
    recordedThrough: target,
    recovered: batch.drafts.length,
    recorded: batch.drafts.length,
    trailing: target < (live?.to ?? head),
    progressed: true,
    ...learnedOf(batch.drafts),
    ...(batch.beliefChecks === undefined ? {} : { beliefChecks: batch.beliefChecks }),
    ...salienceOf(batch, cognition),
  };
}

/** A perception alone changes nothing a decision reads; an episode or a belief does. */
function learnedOf(drafts: readonly RecordedPerception[]) {
  const learned = new Set(
    drafts.flatMap(({ draft }) =>
      draft.type === "EpisodeRecorded" || draft.type === "BeliefRevised" ? [draft.actorId] : [],
    ),
  );
  return learned.size === 0 ? {} : { learned: [...learned] };
}

function salienceOf(
  batch: RevisedBatch,
  cognition: WorldCognitionPolicies,
): { readonly salienceCandidates?: readonly SalienceScoringCandidate[] } {
  if (cognition.observeSalience !== true) return {};
  const candidates = salienceScoringCandidates(batch.drafts);
  return candidates.length === 0 ? {} : { salienceCandidates: candidates };
}
