import type { CognitiveEventDraft, RelationshipRevisedPayload } from "@clockgrove/contracts";
import { decodeEpisodeRecorded, decodePerceptionRecorded } from "@clockgrove/contracts";
import {
  canonicalBytes,
  formEpisode,
  MODEL_SALIENCE_POLICY,
  perceptionSalience,
  type RecordedPerception,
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

/** The batch's perceptions the model may score (`salienceScoringCandidate`). */
export function salienceScoringCandidates(
  drafts: readonly RecordedPerception[],
): SalienceScoringCandidate[] {
  return drafts.filter(
    ({ draft }) =>
      draft.type === "PerceptionRecorded" &&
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
 * state and its current relationship rows (a `from` past every revision reads the latest of each).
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
  const latest = new Map<string, RelationshipRevisedPayload>();
  for (const { payload } of await ports.store.relationshipHistory(authorization, scope, {
    actorIds: perceivers,
    touched: [],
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
      const episode = formEpisode(subject.perception, { score });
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

/** The model scores recorded in stored episodes, by the perception each cites. */
export function recordedSalienceScores(
  episodes: readonly CognitiveEventDraft[],
): ReadonlyMap<string, number> {
  const scores = new Map<string, number>();
  for (const draft of episodes) {
    if (draft.type !== "EpisodeRecorded") continue;
    const episode = decodeEpisodeRecorded(draft.payload);
    if (episode.salience.policyVersion !== MODEL_SALIENCE_POLICY.version) continue;
    for (const perceptionId of episode.perceptionIds)
      scores.set(perceptionId, episode.salience.score);
  }
  return scores;
}

/** The model episodes of replayed perceptions, re-formed from their recorded scores with no model. */
export function replayScoredEpisodes(
  perceptions: readonly CognitiveEventDraft[],
  recorded: ReadonlyMap<string, number>,
): CognitiveEventDraft[] {
  const episodes: CognitiveEventDraft[] = [];
  if (recorded.size === 0) return episodes;
  for (const draft of perceptions) {
    if (draft.type !== "PerceptionRecorded") continue;
    const score = recorded.get(decodePerceptionRecorded(draft.payload).perceptionId);
    if (score === undefined) continue;
    const episode = formEpisode(draft, { score });
    if (episode !== undefined) episodes.push(episode);
  }
  return episodes;
}
