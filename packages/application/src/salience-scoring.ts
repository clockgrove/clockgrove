import type { CognitiveEventDraft, RelationshipRevisedPayload } from "@clockgrove/contracts";
import {
  decodeEpisodeRecorded,
  decodePerceptionRecorded,
  RELATIONSHIP_TYPES,
} from "@clockgrove/contracts";
import {
  canonicalBytes,
  formEpisode,
  MODEL_SALIENCE_POLICY,
  perceptionSalience,
  type RecordedPerception,
  relationshipIdOf,
  salienceScoringCandidate,
  sha256Hex,
} from "@clockgrove/kernel";
import {
  CANT_TELL_OPTION,
  SHADOW_BUDGET_REFUSED,
  type ShadowDecider,
  type ShadowModelOutcome,
  type ShadowStatus,
} from "./decision-shadow.js";
import { decodePartitionState } from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import type { PartitionSnapshotStore } from "./snapshots.js";
import type { WorldPartitionScope } from "./world-command.js";
import type { PerceptionStorePort } from "./world-perception.js";

export const SALIENCE_SCORING_POINT = "episode-salience";

const SCORE_DESCRIPTIONS = [
  "Forgettable routine; nothing to remember.",
  "Barely noticed.",
  "Mildly noticeable, soon forgotten.",
  "Somewhat notable, but ordinary.",
  "Memorable: worth remembering.",
  "Clearly memorable.",
  "Significant to this perceiver.",
  "Very significant; likely to be recalled often.",
  "Striking; it shapes how the perceiver sees those involved.",
  "Deeply affecting.",
  "Unforgettable, life-changing.",
];

/** A recorded perception the table formed no episode for, which the model may score. */
export interface SalienceScoringCandidate {
  readonly commandId: string;
  readonly draft: CognitiveEventDraft;
}

/** The disposition the scoring subject carries: the perceiver's personality component. */
export interface PersonalityLike {
  readonly traits: readonly string[];
  readonly preferences: readonly string[];
  readonly aversions: readonly string[];
  readonly communicationStyle: string;
}

/** One perception to score, with what the perceiver brings to it. */
export interface SalienceScoringSubject {
  readonly requestId: string;
  /** The perceiver. */
  readonly objectId: string;
  readonly commandId: string;
  readonly perceptionId: string;
  readonly simulationTime: string;
  readonly perception: CognitiveEventDraft;
  readonly features: Readonly<{
    sourceEventType: string;
    actorId: string | null;
    targetId: string | null;
    detailLevel: string;
    role: "participant" | "witness";
    relationships: readonly { participantId: string; type: string; magnitude: number }[];
    personality: Readonly<PersonalityLike> | null;
  }>;
}

export interface SalienceScoringPolicy {
  readonly policyVersion: string;
  readonly modelAlias: string;
  /** Basis points, 0 to 10000. */
  readonly confidenceThreshold: number;
  readonly maxCalls: number;
}

export interface SalienceScoringResult {
  readonly requestId: string;
  readonly perceptionId: string;
  readonly status: ShadowStatus;
  readonly score: number | null;
  readonly confidenceBp: number | null;
  readonly detail: string | null;
  readonly episodeId: string | null;
}

/**
 * The batch's perceptions the model may score (`salienceScoringCandidate`): none that formed its
 * episode already, as a perceived deed does whatever its event weighs.
 */
export function salienceScoringCandidates(
  drafts: readonly RecordedPerception[],
): SalienceScoringCandidate[] {
  const remembered = new Set(
    drafts.flatMap(({ draft }) =>
      draft.type === "EpisodeRecorded" ? (draft.payload.perceptionIds as readonly string[]) : [],
    ),
  );
  return drafts.filter(
    ({ draft }) =>
      draft.type === "PerceptionRecorded" &&
      !remembered.has(draft.eventId) &&
      salienceScoringCandidate(decodePerceptionRecorded(draft.payload)),
  );
}

/** The subject of one candidate; `relationships` are the perceiver's current edges. */
export function salienceScoringSubject(
  worldId: string,
  timelineId: string,
  candidate: SalienceScoringCandidate,
  context: {
    readonly relationships: readonly RelationshipRevisedPayload[];
    readonly personality: PersonalityLike | undefined;
  },
): SalienceScoringSubject {
  const perceived = decodePerceptionRecorded(candidate.draft.payload);
  const perceiver = candidate.draft.actorId;
  const actorId = perceived.perceived?.actorId ?? null;
  const targetId = perceived.perceived?.targetId ?? null;
  const { reason } = perceptionSalience(perceived);
  const relationships = context.relationships
    .filter(
      (edge) =>
        edge.fromActorId === perceiver &&
        (edge.toActorId === actorId || edge.toActorId === targetId),
    )
    .map((edge) => ({ participantId: edge.toActorId, type: edge.type, magnitude: edge.magnitude }))
    .sort((a, b) =>
      a.participantId === b.participantId
        ? a.type < b.type
          ? -1
          : a.type > b.type
            ? 1
            : 0
        : a.participantId < b.participantId
          ? -1
          : 1,
    );
  const personality = context.personality;
  return {
    requestId: sha256Hex(
      canonicalBytes([SALIENCE_SCORING_POINT, worldId, timelineId, perceived.perceptionId]),
    ),
    objectId: perceiver,
    commandId: candidate.commandId,
    perceptionId: perceived.perceptionId,
    simulationTime: String(candidate.draft.simulationTime),
    perception: candidate.draft,
    features: {
      sourceEventType: perceived.sourceEventType,
      actorId,
      targetId,
      detailLevel: perceived.detailLevel,
      role: reason === "participant" ? "participant" : "witness",
      relationships,
      personality:
        personality === undefined
          ? null
          : {
              traits: [...personality.traits],
              preferences: [...personality.preferences],
              aversions: [...personality.aversions],
              communicationStyle: personality.communicationStyle,
            },
    },
  };
}

/**
 * The subjects of a batch's candidates: each perceiver's personality from the committed partition
 * state and the latest revision of each of its edges, of every type, to the perceived event's actor
 * and target, read by relationship ID however many other edges it holds (a `from` past every
 * revision reads the latest of each).
 */
export async function salienceScoringContext(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  candidates: readonly SalienceScoringCandidate[],
  ports: {
    readonly store: Pick<PerceptionStorePort, "relationshipHistory">;
    readonly snapshots: Pick<PartitionSnapshotStore, "readCommitted">;
  },
): Promise<SalienceScoringSubject[]> {
  if (candidates.length === 0) return [];
  const perceivers = [...new Set(candidates.map(({ draft }) => draft.actorId))];
  const committed = await ports.snapshots.readCommitted(authorization, scope);
  const personalities = new Map<string, PersonalityLike>();
  if (committed !== undefined)
    for (const entity of decodePartitionState(committed.stored).state.entities)
      if (entity.personality !== undefined && perceivers.includes(entity.objectId))
        personalities.set(entity.objectId, entity.personality);
  const touched = new Map<string, { readonly actorId: string; readonly relationshipId: string }>();
  for (const { draft } of candidates) {
    const perceiver = draft.actorId;
    const seen = decodePerceptionRecorded(draft.payload).perceived;
    for (const participant of [seen?.actorId, seen?.targetId])
      if (participant !== undefined && participant !== perceiver)
        for (const type of RELATIONSHIP_TYPES) {
          const relationshipId = relationshipIdOf(scope.worldId, perceiver, participant, type);
          touched.set(relationshipId, { actorId: perceiver, relationshipId });
        }
  }
  const latest = new Map<string, RelationshipRevisedPayload>();
  for (const { payload } of await ports.store.relationshipHistory(authorization, scope, {
    actorIds: [],
    touched: [...touched.values()],
    from: Number.MAX_SAFE_INTEGER,
  })) {
    const held = latest.get(payload.relationshipId);
    if (held === undefined || payload.revision > held.revision)
      latest.set(payload.relationshipId, payload);
  }
  const relationships = [...latest.values()];
  return candidates.map((candidate) =>
    salienceScoringSubject(scope.worldId, scope.timelineId, candidate, {
      relationships,
      personality: personalities.get(candidate.draft.actorId),
    }),
  );
}

/**
 * One bounded pick per subject, at most `maxCalls`. Only a confident score at or above the model
 * threshold forms an episode and offers it to `propose`; every other outcome offers nothing, so the
 * table's answer stands.
 */
export async function runSalienceScoring(
  subjects: readonly SalienceScoringSubject[],
  policy: SalienceScoringPolicy,
  deciderOf: (subject: SalienceScoringSubject) => ShadowDecider,
  propose: (episode: RecordedPerception) => Promise<void>,
): Promise<readonly SalienceScoringResult[]> {
  const options: Record<string, string> = {};
  for (let score = 0; score <= MODEL_SALIENCE_POLICY.maxScore; score++)
    options[`score:${score}`] = SCORE_DESCRIPTIONS[score]!;
  options[CANT_TELL_OPTION] = "The perception is insufficient to judge.";
  const results: SalienceScoringResult[] = [];
  for (const [index, subject] of subjects.entries()) {
    let outcome: ShadowModelOutcome | undefined;
    if (index < policy.maxCalls) {
      try {
        outcome = await deciderOf(subject).pick({
          alias: policy.modelAlias,
          promptVersion: "episode-salience@1",
          callId: subject.requestId,
          state: JSON.stringify(subject.features),
          options,
          instructions:
            "Rate how memorable this perceived event is to this perceiver, given its relationships to the participants and its personality.",
        });
      } catch {
        // A thrown route is a failure; the table's answer stands.
      }
    }
    const label =
      outcome?.status === "completed" && Object.hasOwn(options, outcome.label)
        ? outcome.label
        : null;
    const score =
      label === null || label === CANT_TELL_OPTION ? null : Number(label.slice("score:".length));
    const confidenceBp =
      outcome?.status === "completed" && outcome.confidence !== null
        ? Math.round(outcome.confidence * 10000)
        : null;
    const budget =
      index >= policy.maxCalls
        ? "calls"
        : outcome?.status === "failed" &&
            (outcome.code === SHADOW_BUDGET_REFUSED || outcome.code === "spend-cap-reached")
          ? "shared-budget"
          : null;
    const status: ShadowStatus =
      budget !== null
        ? "over-budget"
        : label === CANT_TELL_OPTION
          ? "cant-tell"
          : label === null
            ? "failed"
            : confidenceBp === null || confidenceBp < policy.confidenceThreshold
              ? "low-confidence"
              : "picked";
    let episodeId: string | null = null;
    if (status === "picked" && score !== null && score >= MODEL_SALIENCE_POLICY.threshold) {
      const episode = formEpisode(subject.perception, {
        score,
        modelVersion: outcome?.status === "completed" ? outcome.model : "",
      });
      if (episode !== undefined) {
        await propose({ commandId: subject.commandId, draft: episode });
        episodeId = decodeEpisodeRecorded(episode.payload).episodeId;
      }
    }
    results.push({
      requestId: subject.requestId,
      perceptionId: subject.perceptionId,
      status,
      score,
      confidenceBp,
      detail:
        budget ??
        (status === "failed"
          ? outcome?.status === "failed"
            ? outcome.code
            : "missing-answer"
          : null),
      episodeId,
    });
  }
  return results;
}

/** A model score an episode recorded, its model, and the actor's event it was stored after. */
export interface RecordedSalience {
  readonly score: number;
  readonly modelVersion: string;
  /** The ID of the actor's previous stored event other than a relationship revision, if any. */
  readonly after: string | null;
}

/**
 * The model scores recorded in an actor's stored stream (in stream order), by the perception each
 * episode cites, with where each episode stands: after the previous event `cognitionHash` orders
 * (every event but a relationship revision).
 */
export function recordedSalienceScores(
  stream: readonly CognitiveEventDraft[],
): ReadonlyMap<string, RecordedSalience> {
  const scores = new Map<string, RecordedSalience>();
  let after: string | null = null;
  for (const draft of stream) {
    if (draft.type === "RelationshipRevised") continue;
    if (draft.type === "EpisodeRecorded") {
      const episode = decodeEpisodeRecorded(draft.payload);
      if (episode.salience.policyVersion === MODEL_SALIENCE_POLICY.version)
        for (const perceptionId of episode.perceptionIds)
          scores.set(perceptionId, {
            score: episode.salience.score,
            modelVersion: episode.provenance.modelVersion,
            after,
          });
    }
    after = draft.eventId;
  }
  return scores;
}

/**
 * An actor's replayed stream with the episodes the model scored re-formed from their recorded scores,
 * with no model call, each where it was stored: after its recorded predecessor, or first when it had
 * none. An episode whose perception or predecessor the stream does not hold (a replay cut short of
 * it), or that the stream already holds, is left out.
 */
export function placeScoredEpisodes(
  stream: readonly CognitiveEventDraft[],
  recorded: ReadonlyMap<string, RecordedSalience>,
): CognitiveEventDraft[] {
  const placed = [...stream];
  if (recorded.size === 0) return placed;
  const perceptions = new Map<string, CognitiveEventDraft>();
  for (const draft of stream)
    if (draft.type === "PerceptionRecorded")
      perceptions.set(decodePerceptionRecorded(draft.payload).perceptionId, draft);
  // Recorded entries are in stream order, so a predecessor that is itself a scored episode is placed first.
  for (const [perceptionId, { score, modelVersion, after }] of recorded) {
    const perception = perceptions.get(perceptionId);
    if (perception === undefined) continue;
    const episode = formEpisode(perception, { score, modelVersion });
    if (episode === undefined || placed.some(({ eventId }) => eventId === episode.eventId))
      continue;
    const at = after === null ? 0 : placed.findIndex(({ eventId }) => eventId === after) + 1;
    if (at === 0 && after !== null) continue;
    placed.splice(at, 0, episode);
  }
  return placed;
}
