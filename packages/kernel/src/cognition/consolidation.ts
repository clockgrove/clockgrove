// package-export: *

import {
  BELIEF_REVISED_SCHEMA_VERSION,
  type BeliefLastEvidence,
  type BeliefRevisedPayload,
  type BeliefStatus,
  COGNITIVE_PRIVACY_CLASS,
  CONSOLIDATION_MAX_MANIFEST_ITEMS,
  CONSOLIDATION_POLICY_TYPE,
  CONSOLIDATION_RECORDED_SCHEMA_VERSION,
  type CognitiveEventDraft,
  type CognitiveSource,
  type ConsolidationCandidate,
  type ConsolidationDecision,
  type ConsolidationManifest,
  type ConsolidationManifestItem,
  type ConsolidationPolicy,
  ConsolidationPolicyError,
  type ConsolidationProposal,
  type ConsolidationRecordedPayload,
  ConsolidationRefusal,
  cognitiveEventProblem,
  DEFAULT_CONSOLIDATION_POLICY,
  decodeConsolidationPolicy,
  decodeOpaqueId,
  type EpisodeRecordedPayload,
} from "@clockgrove/contracts";
import { canonicalBytes } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";
import { type BeliefPolicy, beliefRevisionId, lastEvidenceOf } from "./beliefs.js";

// Kept on the kernel surface for policy users and the scenario engine.
export {
  CONSOLIDATION_POLICY_TYPE,
  type ConsolidationPolicy,
  ConsolidationPolicyError,
  DEFAULT_CONSOLIDATION_POLICY,
  DEFAULT_CONSOLIDATION_POLICY_RESOURCE,
  decodeConsolidationPolicy,
} from "@clockgrove/contracts";

/** The world's one installed consolidation policy, versioned `<id>@<version>`, else the default. */
export function consolidationPolicyOf(
  installed: readonly {
    readonly id: string;
    readonly version: number;
    readonly value: unknown;
  }[],
): ConsolidationPolicy {
  const found = installed.filter(
    (entry) =>
      typeof entry.value === "object" &&
      entry.value !== null &&
      (entry.value as { type?: unknown }).type === CONSOLIDATION_POLICY_TYPE,
  );
  if (found.length > 1)
    throw new ConsolidationPolicyError("policies", "more than one consolidation policy");
  const [only] = found;
  if (only === undefined) return DEFAULT_CONSOLIDATION_POLICY;
  return decodeConsolidationPolicy(only.value, `${only.id}@${only.version}`);
}

/** Maximum actors a single cadence hint opens, matching the world-reaction hint page. */
export const CONSOLIDATION_PAGE = 16;

/** Whether the policy consolidates `actorId`'s cognition: on, and the actor not opted out. */
export function consolidationOn(policy: ConsolidationPolicy, actorId: string): boolean {
  return policy.consolidation && !policy.optOutActors.includes(actorId);
}

/** The cadence slot a simulation time falls in. */
export function consolidationSlot(simulationTime: number, policy: ConsolidationPolicy): number {
  return Math.floor(simulationTime / policy.cadenceMs);
}

/** `consolidation:` and the SHA-256 of the canonical slot key: one job per actor and slot. */
export function consolidationJobId(
  worldId: string,
  timelineId: string,
  actorId: string | null,
  slot: number,
  audience?: import("@clockgrove/contracts").ConsolidationAudience,
): string {
  if (audience !== undefined)
    return `consolidation:${sha256Hex(canonicalBytes(["consolidation", worldId, timelineId, audience.kind, audience.id, slot]))}`;
  return `consolidation:${sha256Hex(canonicalBytes(["consolidation", worldId, timelineId, actorId, slot]))}`;
}

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

function maintenancePolicyOf(policy: ConsolidationPolicy) {
  const {
    distillationMinimumChoices: _minimum,
    distillationWindow: _window,
    distillationDisagreementCeilingBp: _ceiling,
    ...maintenance
  } = policy;
  return Object.freeze(maintenance);
}

/**
 * Freezes a manifest: the items newest first (simulation time descending, then kind, then ID), at
 * most `limit` and never more than 512, with the SHA-256 of its canonical bytes.
 */
export function freezeConsolidationManifest(
  header: Omit<ConsolidationManifest, "schemaVersion" | "items" | "maintenance"> & {
    readonly maintenance?: Omit<
      NonNullable<ConsolidationManifest["maintenance"]>,
      "policy" | "keepsEvidence"
    > & {
      readonly policy: ConsolidationPolicy;
    };
  },
  items: readonly ConsolidationManifestItem[],
  limit: number,
): { readonly manifest: ConsolidationManifest; readonly manifestHash: string } {
  const kept = [...items]
    .sort(
      (left, right) =>
        right.simulationTime - left.simulationTime ||
        compare(left.kind, right.kind) ||
        compare(left.id, right.id),
    )
    .slice(0, Math.min(limit, CONSOLIDATION_MAX_MANIFEST_ITEMS))
    .map((item) =>
      Object.freeze({
        kind: item.kind,
        id: item.id,
        eventId: item.eventId,
        revision: item.revision,
        payloadHash: item.payloadHash,
        simulationTime: item.simulationTime,
      }),
    );
  const maintenance = header.maintenance;
  const manifest: ConsolidationManifest = Object.freeze({
    ...(header.wakeSelectionHash === undefined
      ? {}
      : { wakeSelectionHash: header.wakeSelectionHash }),
    ...(maintenance === undefined
      ? {}
      : {
          maintenance: {
            keepsEvidence: true as const,
            sources: maintenance.sources,
            policy: maintenancePolicyOf(maintenance.policy),
          },
        }),
    ...(header.audience === undefined
      ? {}
      : {
          audience: Object.freeze({ ...header.audience }),
          publicSources: Object.freeze(
            [...(header.publicSources ?? [])]
              .sort(
                (left, right) =>
                  right.simulationTime - left.simulationTime ||
                  compare(left.eventId, right.eventId),
              )
              .slice(0, Math.min(limit, CONSOLIDATION_MAX_MANIFEST_ITEMS))
              .map((source) => Object.freeze({ ...source })),
          ),
        }),
    schemaVersion: 1,
    consolidationId: header.consolidationId,
    worldId: header.worldId,
    timelineId: header.timelineId,
    actorId: header.actorId,
    slot: header.slot,
    policyVersion: header.policyVersion,
    beliefPolicyVersion: header.beliefPolicyVersion,
    modelVersion: header.modelVersion,
    items: Object.freeze(kept),
  });
  return Object.freeze({ manifest, manifestHash: `sha256:${sha256Hex(canonicalBytes(manifest))}` });
}

/** The manifest's items' stored payloads, by event ID. */
export type ConsolidationPayloads = ReadonlyMap<
  string,
  EpisodeRecordedPayload | BeliefRevisedPayload
>;

const REVISABLE: readonly BeliefStatus[] = ["active", "weakened", "contradicted", "consolidated"];

function payloadOf<T>(payloads: ConsolidationPayloads, item: ConsolidationManifestItem): T {
  const payload = payloads.get(item.eventId);
  if (payload === undefined)
    throw new ConsolidationRefusal(
      "consolidation-manifest-changed",
      `no stored payload for ${item.eventId}`,
    );
  return payload as T;
}

/**
 * The questions a job asks: each direct episode of the actor, newer than a revisable belief and not
 * its own episode, in which the belief's subject took part. Episodes newest first (manifest order),
 * then belief ID; at most `maxDecisions`.
 */
export function consolidationCandidates(
  manifest: ConsolidationManifest,
  payloads: ConsolidationPayloads,
  maxDecisions: number,
): readonly ConsolidationCandidate[] {
  const beliefs = manifest.items
    .filter((item) => item.kind === "belief")
    .map((item) => payloadOf<BeliefRevisedPayload>(payloads, item))
    // Only rules make, raise or end a guess: no model is asked about one.
    .filter((belief) => REVISABLE.includes(belief.status) && belief.guess === undefined)
    .sort((left, right) => compare(left.beliefId, right.beliefId));
  const candidates: ConsolidationCandidate[] = [];
  for (const item of manifest.items) {
    if (item.kind !== "episode") continue;
    const episode = payloadOf<EpisodeRecordedPayload>(payloads, item);
    if (episode.label !== "direct" || !episode.participants.includes(manifest.actorId ?? ""))
      continue;
    for (const belief of beliefs)
      if (
        episode.simulationTime > belief.simulationTime &&
        episode.episodeId !== belief.episodeId &&
        episode.participants.includes(belief.proposition.subject)
      )
        candidates.push(Object.freeze({ beliefId: belief.beliefId, episodeId: episode.episodeId }));
  }
  return Object.freeze(candidates.slice(0, maxDecisions));
}

function manifestItem(
  manifest: ConsolidationManifest,
  kind: ConsolidationManifestItem["kind"],
  id: string,
): ConsolidationManifestItem {
  const item = manifest.items.find((candidate) => candidate.kind === kind && candidate.id === id);
  if (item === undefined)
    throw new ConsolidationRefusal(
      "consolidation-uncited-source",
      `${kind} ${id} is not in the manifest`,
    );
  return item;
}

/**
 * What a belief rests on once `episode` is judged to bear on it: the later of the two. An episode
 * against where a thing is shows no place, so that belief rests on what it did.
 */
function judgedEvidence(
  { proposition }: BeliefRevisedPayload,
  label: ConsolidationDecision["label"],
  episode: EpisodeRecordedPayload,
  before: BeliefLastEvidence | undefined,
): BeliefLastEvidence | undefined {
  if (proposition.relation === "is-at" && label === "contradicts") return before;
  const { sourceEventId, simulationTime, label: epistemic, provenance } = episode;
  const revision = provenance.sources.find(({ id }) => id === sourceEventId)?.revision ?? 0;
  const later =
    before === undefined ||
    simulationTime > before.simulationTime ||
    (simulationTime === before.simulationTime && revision > before.revision);
  return later ? { simulationTime, revision, epistemic } : before;
}

/**
 * The belief revisions a job's decisions propose, with the belief maths of `reviseBelief`: each
 * `supports` or `contradicts` decision revises its belief once more, chained on the revision before
 * it; `unrelated` proposes nothing. Byte-stable for the same inputs.
 */
export function consolidationProposals(input: {
  readonly manifest: ConsolidationManifest;
  readonly payloads: ConsolidationPayloads;
  readonly decisions: readonly ConsolidationDecision[];
  readonly beliefPolicy: BeliefPolicy;
  readonly simulationTime: number;
}): readonly ConsolidationProposal[] {
  const { manifest, payloads, beliefPolicy: policy, simulationTime } = input;
  const heads = new Map<
    string,
    {
      readonly confidence: number;
      readonly revision: number;
      readonly eventId: string;
      readonly lastEvidence: BeliefLastEvidence | undefined;
    }
  >();
  const proposals: ConsolidationProposal[] = [];
  for (const decision of input.decisions) {
    const beliefItem = manifestItem(manifest, "belief", decision.beliefId);
    const episodeItem = manifestItem(manifest, "episode", decision.episodeId);
    if (decision.label === "unrelated") continue;
    const belief = payloadOf<BeliefRevisedPayload>(payloads, beliefItem);
    const head = heads.get(belief.beliefId) ?? {
      confidence: belief.confidence,
      revision: beliefItem.revision,
      eventId: beliefItem.eventId,
      lastEvidence: lastEvidenceOf([belief]),
    };
    let confidence: number;
    let status: BeliefStatus;
    if (decision.label === "supports") {
      confidence = Math.min(10000, head.confidence + policy.reinforcement);
      status = "active";
    } else {
      confidence = Math.max(0, head.confidence - policy.weakening);
      status = confidence < policy.contradictedBelow ? "contradicted" : "weakened";
    }
    const lastEvidence =
      manifest.maintenance?.keepsEvidence === true
        ? judgedEvidence(
            belief,
            decision.label,
            payloadOf<EpisodeRecordedPayload>(payloads, episodeItem),
            head.lastEvidence,
          )
        : undefined;
    const revision = head.revision + 1;
    const eventId = beliefRevisionId(belief.beliefId, manifest.timelineId, revision);
    const payload: BeliefRevisedPayload = {
      beliefId: belief.beliefId,
      provenance: {
        ownerActorId: manifest.actorId!,
        sources: [
          { kind: "event", id: beliefItem.eventId, revision: beliefItem.revision },
          { kind: "event", id: episodeItem.eventId, revision: 1 },
        ],
        acquisition: "consolidation",
        epistemic: "inferred",
        policyVersion: policy.policyVersion,
        modelVersion: decision.model,
      },
      proposition: {
        subject: belief.proposition.subject,
        relation: belief.proposition.relation,
        object: belief.proposition.object,
      },
      confidence,
      status,
      revision,
      previousRevisionId: head.eventId,
      episodeId: decision.episodeId,
      evidence: decision.label,
      ...(lastEvidence === undefined ? {} : { lastEvidence }),
      simulationTime,
    };
    proposals.push({
      kind: "belief-revision",
      beliefId: belief.beliefId,
      episodeId: decision.episodeId,
      label: decision.label,
      cites: [beliefItem.eventId, episodeItem.eventId],
      eventId,
      payloadHash: `sha256:${sha256Hex(canonicalBytes(payload))}`,
      payload,
    });
    heads.set(belief.beliefId, { confidence, revision, eventId, lastEvidence });
  }
  return proposals;
}

/** The SHA-256 of the proposals' canonical bytes, recorded on the job and checked by a replay. */
export function consolidationProposalsHash(proposals: readonly ConsolidationProposal[]): string {
  return `sha256:${sha256Hex(canonicalBytes(proposals))}`;
}

/** Refuses a proposal that cites, or revises from, anything outside the frozen manifest. */
export function checkConsolidationProposals(
  manifest: ConsolidationManifest,
  proposals: readonly ConsolidationProposal[],
): void {
  const eventIds = new Set(manifest.items.map((item) => item.eventId));
  for (const proposal of proposals) {
    manifestItem(manifest, "belief", proposal.beliefId);
    manifestItem(manifest, "episode", proposal.episodeId);
    const cited = [...proposal.cites, ...proposal.payload.provenance.sources.map(({ id }) => id)];
    for (const id of cited)
      if (!eventIds.has(id))
        throw new ConsolidationRefusal(
          "consolidation-uncited-source",
          `proposal ${proposal.eventId} cites ${id}, which is not in the manifest`,
        );
  }
}

function checked(draft: CognitiveEventDraft): CognitiveEventDraft {
  const problem = cognitiveEventProblem(draft);
  if (problem !== undefined) throw new RangeError(`${draft.type} ${draft.eventId}: ${problem}`);
  return draft;
}

/**
 * The cognitive events a job commits: one `BeliefRevised` per proposal, then its
 * `ConsolidationRecorded`. None for an empty manifest: the job then commits only its own state.
 */
export function consolidationDrafts(
  manifest: ConsolidationManifest,
  manifestHash: string,
  proposals: readonly ConsolidationProposal[],
  simulationTime: number,
  modelVersion: string,
): readonly CognitiveEventDraft[] {
  if (manifest.audience !== undefined) return [];
  const [first] = manifest.items;
  if (first === undefined) return [];
  const actorId = manifest.actorId;
  if (actorId === null) throw new TypeError("actor manifest requires an actor");
  const revisions = proposals.map((proposal) =>
    checked({
      schemaVersion: BELIEF_REVISED_SCHEMA_VERSION,
      eventId: decodeOpaqueId(proposal.eventId, "EventId"),
      type: "BeliefRevised",
      actorId,
      simulationTime: BigInt(simulationTime),
      privacyClass: COGNITIVE_PRIVACY_CLASS,
      payloadHash: proposal.payloadHash,
      payload: proposal.payload as unknown as Readonly<Record<string, unknown>>,
    }),
  );
  const cited = new Set(proposals.flatMap((proposal) => proposal.cites));
  const sourceItems =
    cited.size === 0 ? [first] : manifest.items.filter((item) => cited.has(item.eventId));
  const sources: CognitiveSource[] = sourceItems.map((item) => ({
    kind: "event",
    id: item.eventId,
    revision: item.revision,
  }));
  const payload: ConsolidationRecordedPayload = {
    consolidationId: manifest.consolidationId,
    provenance: {
      ownerActorId: actorId,
      sources,
      acquisition: "consolidation",
      epistemic: "inferred",
      policyVersion: manifest.policyVersion,
      modelVersion,
    },
    manifestHash,
    committedEventIds: proposals.map((proposal) => proposal.eventId).sort(compare),
    simulationTime,
  };
  const recorded = checked({
    schemaVersion: CONSOLIDATION_RECORDED_SCHEMA_VERSION,
    eventId: decodeOpaqueId(manifest.consolidationId, "EventId"),
    type: "ConsolidationRecorded",
    actorId,
    simulationTime: BigInt(simulationTime),
    privacyClass: COGNITIVE_PRIVACY_CLASS,
    payloadHash: `sha256:${sha256Hex(canonicalBytes(payload))}`,
    payload: payload as unknown as Readonly<Record<string, unknown>>,
  });
  return Object.freeze([...revisions, recorded]);
}
