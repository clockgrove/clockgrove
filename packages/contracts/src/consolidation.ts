import type { BeliefRevisedPayload } from "./cognitive-events.js";
import { collector } from "./validation.js";

/**
 * Consolidation jobs (`docs/protocols/consolidation.md`, Wave 6 §11, RW-0608): a bounded job over a
 * frozen manifest of one actor's own cognition that proposes belief revisions, which commit as
 * cognitive events. Actor scope only.
 */

/** The decided bound of a manifest (issue 551): at most 512 items, newest first. */
export const CONSOLIDATION_MAX_MANIFEST_ITEMS = 512;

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
  readonly decayIntervalMs: number;
  readonly decayAmount: number;
  readonly accessibilityHorizonMs: number;
  readonly salienceFloor: number;
  readonly revisionLimit: number;
  /** Issue 557: agreeing choices required in the bounded feature-band window. */
  readonly distillationMinimumChoices: number;
  readonly distillationWindow: number;
  readonly distillationDisagreementCeilingBp: number;
}

/** A consolidation policy resource that breaks the schema, at the offending path. */
export class ConsolidationPolicyError extends RangeError {
  /** The policy's other faults. */
  also: readonly ConsolidationPolicyError[] = [];
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "ConsolidationPolicyError";
  }
}

const together = collector(ConsolidationPolicyError);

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
  "decayIntervalMs",
  "decayAmount",
  "accessibilityHorizonMs",
  "salienceFloor",
  "revisionLimit",
];
const DISTILLATION_KEYS = [
  "distillationMinimumChoices",
  "distillationWindow",
  "distillationDisagreementCeilingBp",
];

/** Decodes a `clockgrove.consolidation-policy` resource (schema version 1); any breach throws. */
export function decodeConsolidationPolicy(
  value: unknown,
  policyVersion: string,
): ConsolidationPolicy {
  return together<ConsolidationPolicy>((attempt) => {
    const bad = (path: string, message: string) =>
      attempt(() => {
        throw new ConsolidationPolicyError(path, message);
      });
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new ConsolidationPolicyError("policy", "expected an object");
    const input = value as Record<string, unknown>;
    const keys = Object.keys(input);
    for (const key of keys)
      if (!RESOURCE_KEYS.includes(key) && !DISTILLATION_KEYS.includes(key))
        bad(`policy.${key}`, "unknown member");
    for (const key of RESOURCE_KEYS)
      if (!keys.includes(key)) bad(`policy.${key}`, "missing member");
    if (input.type !== CONSOLIDATION_POLICY_TYPE)
      bad("policy.type", `expected ${CONSOLIDATION_POLICY_TYPE}`);
    if (input.schemaVersion !== 1) bad("policy.schemaVersion", "expected schema version 1");
    if (input.consolidation !== "on" && input.consolidation !== "off")
      bad("policy.consolidation", 'expected "on" or "off"');
    const optOut = input.optOutActors;
    if (!Array.isArray(optOut)) bad("policy.optOutActors", "expected a list of actor ids");
    else
      optOut.forEach((actor: unknown, index) => {
        const previous: unknown = optOut[index - 1];
        if (typeof actor !== "string" || actor.length === 0)
          bad(`policy.optOutActors[${index}]`, "expected an actor id");
        else if (typeof previous === "string" && previous >= actor)
          bad(`policy.optOutActors[${index}]`, "expected unique actor ids in sorted order");
      });
    const integer = (key: string, min: number, max: number, what: string) => {
      const found = input[key];
      if (typeof found !== "number" || !Number.isSafeInteger(found) || found < min || found > max)
        return bad(`policy.${key}`, `expected ${what}`);
      return found;
    };
    const distillationInteger = (key: string, fallback: number, min: number, max: number) => {
      if (input[key] === undefined) return fallback;
      return integer(key, min, max, `an integer from ${min} to ${max}`);
    };
    const distillationWindow = distillationInteger(
      "distillationWindow",
      50,
      1,
      CONSOLIDATION_MAX_MANIFEST_ITEMS,
    );
    const distillationMinimumChoices = distillationInteger(
      "distillationMinimumChoices",
      20,
      1,
      distillationWindow ?? CONSOLIDATION_MAX_MANIFEST_ITEMS,
    );
    if (
      distillationMinimumChoices !== undefined &&
      distillationWindow !== undefined &&
      distillationMinimumChoices > distillationWindow
    )
      bad("policy.distillationMinimumChoices", "minimum exceeds window");
    const modelAlias = input.modelAlias;
    if (typeof modelAlias !== "string" || modelAlias.length === 0)
      bad("policy.modelAlias", "expected a model alias");
    return Object.freeze({
      policyVersion,
      distillationMinimumChoices,
      distillationWindow,
      distillationDisagreementCeilingBp: distillationInteger(
        "distillationDisagreementCeilingBp",
        500,
        0,
        10000,
      ),
      consolidation: input.consolidation === "on",
      optOutActors: Object.freeze(Array.isArray(optOut) ? [...(optOut as string[])] : []),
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
      decayIntervalMs: integer("decayIntervalMs", 1, Number.MAX_SAFE_INTEGER, "a positive integer"),
      decayAmount: integer("decayAmount", 1, 10000, "integer basis points from 1 to 10000"),
      accessibilityHorizonMs: integer(
        "accessibilityHorizonMs",
        0,
        Number.MAX_SAFE_INTEGER,
        "a non-negative integer",
      ),
      salienceFloor: integer("salienceFloor", 0, Number.MAX_SAFE_INTEGER, "a non-negative integer"),
      revisionLimit: integer("revisionLimit", 1, Number.MAX_SAFE_INTEGER, "a positive integer"),
      dailyBudgetMicrousd: integer(
        "dailyBudgetMicrousd",
        0,
        Number.MAX_SAFE_INTEGER,
        "a non-negative integer",
      ),
    });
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
  decayIntervalMs: 86_400_000,
  decayAmount: 1000,
  accessibilityHorizonMs: 604_800_000,
  salienceFloor: 5,
  revisionLimit: 16,
  distillationMinimumChoices: 20,
  distillationWindow: 50,
  distillationDisagreementCeilingBp: 500,
});

export const DEFAULT_CONSOLIDATION_POLICY: ConsolidationPolicy = decodeConsolidationPolicy(
  DEFAULT_CONSOLIDATION_POLICY_RESOURCE,
  "clockgrove.default-consolidation-policy@1",
);

export const CONSOLIDATION_ITEM_KINDS = ["belief", "episode"] as const;
export type ConsolidationItemKind = (typeof CONSOLIDATION_ITEM_KINDS)[number];

/** One frozen source: an episode, or a belief at its current revision. */
export interface ConsolidationManifestItem {
  readonly kind: ConsolidationItemKind;
  /** The episode ID or the belief ID. */
  readonly id: string;
  /** The `EpisodeRecorded` or `BeliefRevised` event ID. */
  readonly eventId: string;
  /** The belief's revision; 1 for an episode. */
  readonly revision: number;
  /** The stored event's `payload_hash`. */
  readonly payloadHash: string;
  readonly simulationTime: number;
}

/** Public evidence selection; it never grants access to actor cognition. */
export interface ConsolidationAudience {
  readonly kind: "family" | "space" | "world";
  /** Family: the actor inspected by the public household view. */
  readonly id: string;
}

/** Public immutable household edge fields, cited through their canonical source event. */
export interface ConsolidationFamilyFact {
  readonly edgeId: string;
  readonly type: "parent-of" | "member-of";
  readonly from: string;
  readonly to: string;
}

export interface ConsolidationPublicSource {
  readonly familyFacts?: readonly ConsolidationFamilyFact[];
  readonly eventId: string;
  readonly payloadHash: string;
  readonly simulationTime: number;
}

/** Frozen maintenance settings exclude decision distillation, which does not run in maintenance. */
export type ConsolidationMaintenancePolicy = Omit<
  ConsolidationPolicy,
  "distillationMinimumChoices" | "distillationWindow" | "distillationDisagreementCeilingBp"
>;

/** What a job reads, frozen when it starts; its hash is recorded on the job and on the event. */
export interface ConsolidationManifest {
  /** Commitment to the system-only frozen actor wake decision evidence. */
  readonly wakeSelectionHash?: string;
  readonly maintenance?: {
    /** The job's revisions carry `lastEvidence`; absent on a job frozen before they did. */
    readonly keepsEvidence?: true;
    readonly policy: ConsolidationMaintenancePolicy;
    readonly sources: readonly {
      readonly eventId: string;
      readonly payloadHash: string;
      readonly simulationTime: number;
      readonly payload: Readonly<Record<string, unknown>>;
    }[];
  };
  readonly schemaVersion: 1;
  readonly consolidationId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly actorId: string | null;
  readonly audience?: ConsolidationAudience;
  readonly publicSources?: readonly ConsolidationPublicSource[];
  /** The cadence slot: `floor(simulationTime / cadenceMs)`. */
  readonly slot: number;
  /** The consolidation policy, `<id>@<version>`. */
  readonly policyVersion: string;
  /** The belief policy whose maths turns answers into revisions. */
  readonly beliefPolicyVersion: string;
  /** The pinned provider model or the caller's versioned route identifier. */
  readonly modelVersion: string;
  /** Newest first: simulation time descending, then kind, then ID; at most 512. */
  readonly items: readonly ConsolidationManifestItem[];
}

/** The decision point's options (ADR actor decision ladder §6, "evidence against a belief"). */
export const CONSOLIDATION_LABELS = ["supports", "contradicts", "unrelated"] as const;
export type ConsolidationLabel = (typeof CONSOLIDATION_LABELS)[number];

/** One question: does this episode bear on this belief? */
export interface ConsolidationCandidate {
  readonly beliefId: string;
  readonly episodeId: string;
}

/** One journaled decision point, as wake triage journals its own. */
export interface ConsolidationDecision {
  readonly pointId: "consolidation-evidence";
  readonly callId: string;
  readonly beliefId: string;
  readonly episodeId: string;
  readonly modelAlias: string;
  readonly model: string;
  readonly status: "picked" | "cant-tell" | "low-confidence" | "failed";
  /** The model's answer, or null when it gave none. */
  readonly answer: ConsolidationLabel | null;
  /** The label applied: the answer when picked, else the deterministic fallback `unrelated`. */
  readonly label: ConsolidationLabel;
  readonly confidenceBp: number | null;
  readonly confidenceThreshold: number;
  readonly cause: string;
  readonly latencyMs: number | null;
  readonly costMicrousd: number | null;
}

export const CONSOLIDATION_CLAIM_LABELS = ["one-claim", "several-claims"] as const;
export type ConsolidationClaimLabel = (typeof CONSOLIDATION_CLAIM_LABELS)[number];

/** One recorded single-claim answer for a summary entry (issue 1758). */
export interface ConsolidationClaimCheck {
  readonly pointId: "consolidation-single-claim";
  /** `${consolidationId}:claim:${index}` */
  readonly callId: string;
  /** The entry's index in the proposal's sentences. */
  readonly index: number;
  /** The entry text judged. */
  readonly text: string;
  /** Present on a field guide's entries: the job keeps the guide's read restriction even when it fails. */
  readonly guide?: true;
  readonly modelAlias: string;
  /** `none` when no decision model was configured. */
  readonly model: string;
  readonly status: "picked" | "cant-tell" | "low-confidence" | "failed";
  /** The model's known answer, else null. */
  readonly answer: ConsolidationClaimLabel | null;
  /** The answer applied: `several-claims` refuses; null (no usable answer) accepts on the exact checks alone. */
  readonly applied: ConsolidationClaimLabel | null;
  readonly confidenceBp: number | null;
  readonly confidenceThreshold: number;
  readonly cause: string;
  readonly latencyMs: number | null;
  readonly costMicrousd: number | null;
}

/** A candidate belief revision; the only proposal kind this Objective makes. */
export interface ConsolidationProposal {
  readonly kind: "belief-revision";
  readonly beliefId: string;
  readonly episodeId: string;
  readonly label: "supports" | "contradicts";
  /** The manifest event IDs it cites: the belief's revision and the episode, in that order. */
  readonly cites: readonly string[];
  readonly eventId: string;
  readonly payloadHash: string;
  readonly payload: BeliefRevisedPayload;
}

export const CONSOLIDATION_JOB_STATES = [
  "requested",
  "manifested",
  "decided",
  "committed",
  "failed",
  "skipped",
] as const;
export type ConsolidationJobState = (typeof CONSOLIDATION_JOB_STATES)[number];

/** The states a job is running in; at most one such job per actor. */
export const CONSOLIDATION_RUNNING_STATES = ["requested", "manifested", "decided"] as const;

export const CONSOLIDATION_STEPS = ["manifest", "decide", "commit"] as const;
export type ConsolidationStep = (typeof CONSOLIDATION_STEPS)[number];

/** Typed refusals of a job's outputs; a refused job ends `failed`, commits nothing. */
export const CONSOLIDATION_REFUSAL_CODES = [
  /** A proposal cites an item not in the frozen manifest, or a summary entry is malformed. */
  "consolidation-uncited-source",
  /** A recorded model answer marks a summary entry as more than one claim. */
  "consolidation-compound-claim",
  /** A manifest belief's head moved before the commit. */
  "consolidation-stale-belief",
  /** A source's stored payload no longer matches its frozen hash. */
  "consolidation-manifest-changed",
  /** The active policy version or model alias differs from the recorded inputs. */
  "consolidation-policy-changed",
  /** The decision model failed or was unavailable. */
  "consolidation-model-failed",
  /** The world's mode, a budget or its admission hook refused the job's model call. */
  "consolidation-usage-refused",
  /** A workflow step could not finish after its retries. */
  "consolidation-step-exhausted",
] as const;
export type ConsolidationRefusalCode = (typeof CONSOLIDATION_REFUSAL_CODES)[number];

export const CONSOLIDATION_SKIP_REASONS = ["daily-budget-exhausted"] as const;
export type ConsolidationSkipReason = (typeof CONSOLIDATION_SKIP_REASONS)[number];

/** A refusal of a job's outputs, with its typed code. */
export class ConsolidationRefusal extends Error {
  constructor(
    readonly code: ConsolidationRefusalCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "ConsolidationRefusal";
  }
}

/** One material sentence, with literal event IDs from the frozen consolidation manifest. */
export interface SummarySentence {
  readonly text: string;
  readonly cites: readonly string[];
}

/** Structured model output. Every sentence must pass citation validation before document adoption. */
export interface SummaryProposal {
  readonly sentences: readonly SummarySentence[];
}

/** The immutable evidence stored with a summary document version. */
export interface SummaryEvidence extends SummaryProposal {
  readonly consolidationId: string;
}

/** Issue 554: actor-private intended audience; preparing a guide grants no read access. */
export interface FieldGuideProposal extends SummaryProposal {
  readonly guide: {
    readonly title: string;
    readonly audience: { readonly kind: "actor"; readonly actorId: string };
    readonly changes: { readonly what: string; readonly why: string };
  };
  readonly sentences: readonly (SummarySentence & {
    readonly confidence: number;
    readonly limits: string;
  })[];
}
