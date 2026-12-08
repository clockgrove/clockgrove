import {
  type BeliefRelation,
  type BeliefRevisedPayload,
  type CognitiveEventDraft,
  decodeBeliefRevised,
  decodeOpaqueId,
  type PerceptionRecordedPayload,
  type RelationshipRevisedPayload,
} from "@clockgrove/contracts";
import {
  beliefIdOf,
  formEpisode,
  perceptionIdOf,
  relationshipIdOf,
  reviseWorldBeliefs,
} from "@clockgrove/kernel";
import { computePayloadHash } from "./journal-verification.js";
import type { WorldCommandPerceptions } from "./world-perception.js";

export interface GuideReading {
  readonly actorId: string;
  readonly authorId: string;
  readonly shareId: string;
  readonly shareSequence: number;
  readonly throughRevision: number;
  readonly simulationTime: number;
  readonly spaceId: string;
  readonly claims: readonly {
    subject: string;
    relation: BeliefRelation;
    confidence: number;
    epistemic: string;
  }[];
}

/** Indexed cognitive heads needed for this recipient and the author's disclosed claims. */
export function guideReadingKeys(worldId: string, reading: GuideReading) {
  const actorId = reading.actorId;
  return {
    beliefs: [
      ...new Set(
        reading.claims.map(({ subject, relation }) =>
          beliefIdOf(worldId, actorId, { subject, relation, object: actorId }),
        ),
      ),
    ].map((beliefId) => ({ actorId, beliefId })),
    trust: relationshipIdOf(worldId, actorId, reading.authorId, "trust"),
  };
}

/** A successful read is a recipient-local experience of attributed advice. Written claims use
 * exactly the same confidence, trust decay, and firsthand precedence as a spoken statement. */
export function learnGuideReading(
  reading: GuideReading,
  scope: { worldId: string; timelineId: string },
  commandId: string,
  policies: WorldCommandPerceptions,
  history: readonly { timelineId: string; payload: BeliefRevisedPayload }[],
  trust: readonly { timelineId: string; payload: RelationshipRevisedPayload }[],
): readonly CognitiveEventDraft[] {
  const { actorId, shareId, shareSequence, authorId, simulationTime, spaceId } = reading;
  if (!policies.policy.actors.includes(actorId)) return [];
  const perceptionId = perceptionIdOf(shareId, actorId);
  const payload: PerceptionRecordedPayload = {
    perceptionId,
    sourceEventId: shareId,
    sourceEventType: "guide.read",
    sourceRevision: shareSequence,
    provenance: {
      ownerActorId: actorId,
      sources: [{ kind: "event", id: shareId, revision: shareSequence }],
      acquisition: "testimony",
      epistemic: "hearsay",
      policyVersion: policies.policy.policyVersion,
      modelVersion: "none",
    },
    reasonCode: "direct-target",
    detailLevel: "full",
    modality: "interpreted",
    resolverVersion: "field-guide-reading@1",
    perceived: { simulationTime, spaceId, regionIds: [], actorId: authorId, targetId: actorId },
  };
  const perception: CognitiveEventDraft = {
    schemaVersion: 2,
    eventId: decodeOpaqueId(perceptionId, "EventId"),
    type: "PerceptionRecorded",
    actorId,
    simulationTime: BigInt(simulationTime),
    privacyClass: "private_cognition",
    payload: payload as unknown as Readonly<Record<string, unknown>>,
    payloadHash: computePayloadHash(payload),
  };
  const episode = formEpisode(perception);
  if (episode === undefined) return [perception];
  const drafts = [perception, episode];
  if (policies.beliefs === undefined) return drafts;
  const known = [...history];
  const weight = (claim: GuideReading["claims"][number]) =>
    claim.epistemic === "hearsay" ? claim.confidence : 10000;
  for (const claim of [...reading.claims].sort((a, b) => weight(b) - weight(a))) {
    const fold = reviseWorldBeliefs(
      [
        {
          commandId,
          draft: episode,
          testimony: {
            speakerId: authorId,
            subjectId: claim.subject,
            relation: claim.relation,
            edition: {
              throughRevision: reading.throughRevision,
              heardConfidence: claim.epistemic === "hearsay" ? claim.confidence : null,
            },
          },
        },
      ],
      { scope, policy: policies.beliefs, history: known },
      policies.relationships === undefined
        ? undefined
        : { policy: policies.relationships, history: trust },
    );
    for (const { draft } of fold.perceptions) {
      if (draft.type !== "BeliefRevised") continue;
      drafts.push(draft);
      known.push({ timelineId: scope.timelineId, payload: decodeBeliefRevised(draft.payload) });
    }
  }
  return drafts;
}
