import {
  BELIEF_REVISED_SCHEMA_VERSION,
  type BeliefRevisedPayload,
  type BeliefStatus,
  COGNITIVE_PRIVACY_CLASS,
  CONSOLIDATION_MAX_MANIFEST_ITEMS,
  CONSOLIDATION_RECORDED_SCHEMA_VERSION,
  type CognitiveEventDraft,
  type CognitiveSource,
  type ConsolidationCandidate,
  type ConsolidationDecision,
  type ConsolidationManifest,
  type ConsolidationManifestItem,
  type ConsolidationProposal,
  type ConsolidationRecordedPayload,
  ConsolidationRefusal,
  cognitiveEventProblem,
  decodeOpaqueId,
  type EpisodeRecordedPayload,
} from "@clockgrove/contracts";
import { canonicalBytes } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";
import { type BeliefPolicy, beliefRevisionId } from "./beliefs.js";

/** The pack resource type that sets the consolidation policy (`docs/protocols/consolidation.md`). */
export const CONSOLIDATION_POLICY_TYPE = "clockgrove.consolidation-policy";

/** A decoded consolidation policy; `policyVersion` is recorded on every job and its manifest. */
export interface ConsolidationPolicy {
  readonly policyVersion: string;
  readonly consolidation: boolean;
  /** Unique and sorted. */
  readonly optOutActors: readonly string[];
  /** Simulated milliseconds per cadence slot; at most one job per actor and slot. */
  readonly cadenceMs: number;
  /** 1 to 512. */
  readonly maxManifestItems: number;
  /** 1 to 64. */
  readonly maxDecisions: number;
  readonly modelAlias: string;
  /** Basis points, 0 to 10000. */
  readonly confidenceThreshold: number;
  /** What one job reserves from the world's daily budget. */
  readonly jobCeilingMicrousd: number;
  /** The world's reservations per simulated day. */
  readonly dailyBudgetMicrousd: number;
}

/** A consolidation policy resource that breaks the schema, at the offending path. */
export class ConsolidationPolicyError extends RangeError {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "ConsolidationPolicyError";
  }
}

const RESOURCE_KEYS = [
  "type",
  "schemaVersion",
  "consolidation",
  "optOutActors",
  "cadenceMs",
  "maxManifestItems",
  "maxDecisions",
  "modelAlias",
  "confidenceThreshold",
  "jobCeilingMicrousd",
  "dailyBudgetMicrousd",
];

/** Decodes a `clockgrove.consolidation-policy` resource (schema version 1); any breach throws. */
export function decodeConsolidationPolicy(
  value: unknown,
  policyVersion: string,
): ConsolidationPolicy {
  const bad = (path: string, message: string): never => {
    throw new ConsolidationPolicyError(path, message);
  };
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return bad("policy", "expected an object");
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input);
  for (const key of keys) if (!RESOURCE_KEYS.includes(key)) bad(`policy.${key}`, "unknown member");
  for (const key of RESOURCE_KEYS) if (!keys.includes(key)) bad(`policy.${key}`, "missing member");
  if (input.type !== CONSOLIDATION_POLICY_TYPE)
    bad("policy.type", `expected ${CONSOLIDATION_POLICY_TYPE}`);
  if (input.schemaVersion !== 1) bad("policy.schemaVersion", "expected schema version 1");
  if (input.consolidation !== "on" && input.consolidation !== "off")
    bad("policy.consolidation", 'expected "on" or "off"');
  const optOut = input.optOutActors;
  if (!Array.isArray(optOut)) return bad("policy.optOutActors", "expected a list of actor ids");
  optOut.forEach((actor: unknown, index) => {
    if (typeof actor !== "string" || actor.length === 0)
      bad(`policy.optOutActors[${index}]`, "expected an actor id");
    if (index > 0 && !((optOut[index - 1] as string) < (actor as string)))
      bad(`policy.optOutActors[${index}]`, "expected unique actor ids in sorted order");
  });
  const integer = (key: string, min: number, max: number, what: string): number => {
    const found = input[key];
    if (typeof found !== "number" || !Number.isSafeInteger(found) || found < min || found > max)
      return bad(`policy.${key}`, `expected ${what}`);
    return found;
  };
  const modelAlias = input.modelAlias;
  if (typeof modelAlias !== "string" || modelAlias.length === 0)
    bad("policy.modelAlias", "expected a model alias");
  return Object.freeze({
    policyVersion,
    consolidation: input.consolidation === "on",
    optOutActors: Object.freeze([...(optOut as string[])]),
    cadenceMs: integer("cadenceMs", 1, Number.MAX_SAFE_INTEGER, "a positive integer"),
    maxManifestItems: integer(
      "maxManifestItems",
      1,
      CONSOLIDATION_MAX_MANIFEST_ITEMS,
      `an integer from 1 to ${CONSOLIDATION_MAX_MANIFEST_ITEMS}`,
    ),
    maxDecisions: integer("maxDecisions", 1, 64, "an integer from 1 to 64"),
    modelAlias: modelAlias as string,
    confidenceThreshold: integer(
      "confidenceThreshold",
      0,
      10000,
      "integer basis points from 0 to 10000",
    ),
    jobCeilingMicrousd: integer(
      "jobCeilingMicrousd",
      0,
      Number.MAX_SAFE_INTEGER,
      "a non-negative integer",
    ),
    dailyBudgetMicrousd: integer(
      "dailyBudgetMicrousd",
      0,
      Number.MAX_SAFE_INTEGER,
      "a non-negative integer",
    ),
  });
}

/** The engine's policy for a pack without a consolidation policy resource: on for every actor. */
export const DEFAULT_CONSOLIDATION_POLICY_RESOURCE = Object.freeze({
  type: CONSOLIDATION_POLICY_TYPE,
  schemaVersion: 1,
  consolidation: "on",
  optOutActors: Object.freeze([] as string[]),
  cadenceMs: 86_400_000,
  maxManifestItems: CONSOLIDATION_MAX_MANIFEST_ITEMS,
  maxDecisions: 16,
  modelAlias: "consolidation-evidence",
  confidenceThreshold: 7000,
  jobCeilingMicrousd: 16000,
  dailyBudgetMicrousd: 1_000_000,
});

export const DEFAULT_CONSOLIDATION_POLICY: ConsolidationPolicy = decodeConsolidationPolicy(
  DEFAULT_CONSOLIDATION_POLICY_RESOURCE,
  "clockgrove.default-consolidation-policy@1",
);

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
  actorId: string,
  slot: number,
): string {
  return `consolidation:${sha256Hex(canonicalBytes(["consolidation", worldId, timelineId, actorId, slot]))}`;
}

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Freezes a manifest: the items newest first (simulation time descending, then kind, then ID), at
 * most `limit` and never more than 512, with the SHA-256 of its canonical bytes.
 */
export function freezeConsolidationManifest(
  header: Omit<ConsolidationManifest, "schemaVersion" | "items">,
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
  const manifest: ConsolidationManifest = Object.freeze({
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

const REVISABLE: readonly BeliefStatus[] = ["active", "weakened", "contradicted"];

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
    .filter((belief) => REVISABLE.includes(belief.status))
    .sort((left, right) => compare(left.beliefId, right.beliefId));
  const candidates: ConsolidationCandidate[] = [];
  for (const item of manifest.items) {
    if (item.kind !== "episode") continue;
    const episode = payloadOf<EpisodeRecordedPayload>(payloads, item);
    if (episode.label !== "direct" || !episode.participants.includes(manifest.actorId)) continue;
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
    { readonly confidence: number; readonly revision: number; readonly eventId: string }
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
    const revision = head.revision + 1;
    const eventId = beliefRevisionId(belief.beliefId, manifest.timelineId, revision);
    const payload: BeliefRevisedPayload = {
      beliefId: belief.beliefId,
      provenance: {
        ownerActorId: manifest.actorId,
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
    heads.set(belief.beliefId, { confidence, revision, eventId });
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
  const [first] = manifest.items;
  if (first === undefined) return [];
  const actorId = manifest.actorId;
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
