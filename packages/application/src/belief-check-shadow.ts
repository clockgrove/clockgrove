import type { BeliefProposition, BeliefRevisedPayload } from "@clockgrove/contracts";
import { decodeEpisodeRecorded } from "@clockgrove/contracts";
import { canonicalBytes, type PerceivedCognition, sha256Hex } from "@clockgrove/kernel";
import {
  CANT_TELL_OPTION,
  decisionShadowLatency,
  SHADOW_BUDGET_REFUSED,
  type ShadowDecider,
  type ShadowModelOutcome,
  type ShadowStatus,
} from "./decision-shadow.js";

const POINT = "belief-check";
const choices = {
  supports: "The experience supports the belief that this resource relieves the need.",
  contradicts: "The experience contradicts that belief.",
  unrelated: "The experience gives no evidence about whether this resource relieves the need.",
};
type BeliefCheckAnswer = keyof typeof choices;

export interface BeliefCheckSubject {
  readonly requestId: string;
  readonly objectId: string;
  readonly commandId: string;
  readonly simulationTime: string;
  readonly features: Readonly<{
    relation: BeliefProposition["relation"];
    sourceEventType: string;
    resourceKind: "food" | "water";
    quantityAfter: number;
    previousEvidence: "supports" | "contradicts";
  }>;
  readonly baseline: Readonly<{ choice: BeliefCheckAnswer; novel: boolean }>;
}

export interface BeliefCheckShadowPolicy {
  readonly policyVersion: string;
  readonly modelAlias: string;
  readonly confidenceThreshold: number;
  readonly maxCalls: number;
}

export interface BeliefCheckShadowRecord extends BeliefCheckSubject {
  readonly schemaVersion: 1;
  readonly pointId: typeof POINT;
  readonly signature: string;
  readonly policyVersion: string;
  readonly modelAlias: string;
  readonly confidenceThreshold: number;
  readonly model: string | null;
  readonly latencyMs: number | null;
  readonly costMicrousd: number | null;
  readonly shadow: Readonly<{
    status: ShadowStatus;
    choice: BeliefCheckAnswer | typeof CANT_TELL_OPTION | null;
    novel: boolean | null;
    confidenceBp: number | null;
    detail: string | null;
  }>;
}

/** Direct encounters with a food or water holder are observations of the matching proposition. */
export function observedBelief(perceived: PerceivedCognition): BeliefProposition | undefined {
  const { draft, holder } = perceived;
  if (draft.type !== "EpisodeRecorded" || holder?.resourceKind === undefined) return undefined;
  const episode = decodeEpisodeRecorded(draft.payload);
  if (
    episode.label !== "direct" ||
    draft.actorId === holder.objectId ||
    !episode.participants.includes(draft.actorId) ||
    !episode.participants.includes(holder.objectId)
  )
    return undefined;
  return {
    subject: holder.objectId,
    relation: holder.resourceKind === "food" ? "relieves-hunger" : "relieves-thirst",
    object: draft.actorId,
  };
}

/** Compare with the committed fold's answer. Novelty is a change in related evidence polarity. */
export function beliefCheckSubject(
  worldId: string,
  timelineId: string,
  perceived: PerceivedCognition,
  previous: BeliefRevisedPayload,
  revised: BeliefRevisedPayload | undefined,
): BeliefCheckSubject {
  const episode = decodeEpisodeRecorded(perceived.draft.payload);
  const holder = perceived.holder;
  if (holder?.resourceKind === undefined)
    throw new TypeError("belief check needs a resource holder");
  const choice = revised?.evidence ?? "unrelated";
  return {
    requestId: sha256Hex(
      canonicalBytes([POINT, worldId, timelineId, previous.beliefId, episode.episodeId]),
    ),
    objectId: perceived.draft.actorId,
    commandId: perceived.commandId,
    simulationTime: String(episode.simulationTime),
    features: {
      relation: previous.proposition.relation,
      sourceEventType: episode.sourceEventType,
      resourceKind: holder.resourceKind,
      quantityAfter: holder.quantityAfter,
      previousEvidence: previous.evidence,
    },
    baseline: { choice, novel: choice !== "unrelated" && choice !== previous.evidence },
  };
}

/** One bounded Choice together with a named Boolean in the same gateway call. */
export async function runBeliefCheckShadow(
  subjects: readonly BeliefCheckSubject[],
  policy: BeliefCheckShadowPolicy,
  deciderOf: (subject: BeliefCheckSubject) => ShadowDecider,
  record: (record: BeliefCheckShadowRecord) => Promise<void>,
): Promise<void> {
  const options = { ...choices, [CANT_TELL_OPTION]: "The evidence is insufficient to judge." };
  for (const [index, subject] of subjects.entries()) {
    let outcome: ShadowModelOutcome | undefined;
    if (index < policy.maxCalls) {
      try {
        outcome = await deciderOf(subject).pick({
          alias: policy.modelAlias,
          promptVersion: "belief-check-shadow@1",
          callId: subject.requestId,
          state: JSON.stringify(subject.features),
          options,
          instructions:
            "Classify this direct experience against the actor's existing belief. Consider whether the holder still has the matching resource after the experience.",
          questions: {
            novel:
              "Does this experience provide related evidence of the opposite polarity from the evidence that the belief already holds?",
          },
        });
      } catch {
        // Record thrown routes as failures with unknown cost and latency.
      }
    }
    const label =
      outcome?.status === "completed" && Object.hasOwn(options, outcome.label)
        ? (outcome.label as keyof typeof options)
        : null;
    const novel = outcome?.status === "completed" ? (outcome.answers?.novel ?? null) : null;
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
          : label === null || novel === null
            ? "failed"
            : confidenceBp === null || confidenceBp < policy.confidenceThreshold
              ? "low-confidence"
              : "picked";
    await record({
      ...subject,
      schemaVersion: 1,
      pointId: POINT,
      signature: sha256Hex(
        canonicalBytes([
          POINT,
          subject.objectId,
          subject.features.relation,
          subject.features.sourceEventType,
        ]),
      ),
      policyVersion: policy.policyVersion,
      modelAlias: policy.modelAlias,
      confidenceThreshold: policy.confidenceThreshold,
      model: outcome?.model ?? null,
      latencyMs: budget === null ? (outcome?.latencyMs ?? null) : null,
      costMicrousd: outcome?.costMicrousd ?? null,
      shadow: {
        status,
        choice: label,
        novel,
        confidenceBp,
        detail:
          budget ??
          (status === "failed"
            ? outcome?.status === "failed"
              ? outcome.code
              : "missing-answer"
            : null),
      },
    });
  }
}

/** Summarizes recorded answers without a provider or a second deterministic fold. */
export function beliefCheckShadowReport(records: readonly BeliefCheckShadowRecord[]) {
  const answers = records.filter(
    ({ shadow }) => shadow.status === "picked" || shadow.status === "low-confidence",
  );
  const agreed = answers.filter(({ shadow, baseline }) => shadow.choice === baseline.choice).length;
  const noveltyAgreed = answers.filter(
    ({ shadow, baseline }) => shadow.novel === baseline.novel,
  ).length;
  const count = (status: ShadowStatus) =>
    records.filter(({ shadow }) => shadow.status === status).length;
  const latency = decisionShadowLatency(records);
  return {
    schemaVersion: 1,
    points: [
      {
        pointId: POINT,
        decisions: records.length,
        answered: answers.length,
        agreed,
        agreementRate: answers.length === 0 ? null : agreed / answers.length,
        noveltyAgreed,
        noveltyAgreementRate: answers.length === 0 ? null : noveltyAgreed / answers.length,
        picked: count("picked"),
        lowConfidence: count("low-confidence"),
        cantTell: count("cant-tell"),
        failed: count("failed"),
        overBudget: count("over-budget"),
        costMicrousd: records.reduce((total, item) => total + (item.costMicrousd ?? 0), 0),
        unknownCostCalls: records.filter(
          (item) => item.costMicrousd === null && item.shadow.status !== "over-budget",
        ).length,
        meanLatencyMs: latency.meanMs,
        p50LatencyMs: latency.p50Ms,
        p95LatencyMs: latency.p95Ms,
      },
    ],
  };
}
