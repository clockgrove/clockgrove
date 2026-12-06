import type { BeliefRevisedPayload } from "./cognitive-events.js";

/**
 * Consolidation jobs (`docs/protocols/consolidation.md`, Wave 6 §11, RW-0608): a bounded job over a
 * frozen manifest of one actor's own cognition that proposes belief revisions, which commit as
 * cognitive events. Actor scope only.
 */

/** The decided bound of a manifest (issue 551): at most 512 items, newest first. */
export const CONSOLIDATION_MAX_MANIFEST_ITEMS = 512;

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

/** What a job reads, frozen when it starts; its hash is recorded on the job and on the event. */
export interface ConsolidationManifest {
  readonly schemaVersion: 1;
  readonly consolidationId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly actorId: string;
  /** The cadence slot: `floor(simulationTime / cadenceMs)`. */
  readonly slot: number;
  /** The consolidation policy, `<id>@<version>`. */
  readonly policyVersion: string;
  /** The belief policy whose maths turns answers into revisions. */
  readonly beliefPolicyVersion: string;
  /** The decision model alias asked. */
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
  /** A proposal cites an item not in the frozen manifest. */
  "consolidation-uncited-source",
  /** A manifest belief's head moved before the commit. */
  "consolidation-stale-belief",
  /** A source's stored payload no longer matches its frozen hash. */
  "consolidation-manifest-changed",
  /** The active policy version or model alias differs from the recorded inputs. */
  "consolidation-policy-changed",
  /** The decision model failed or was unavailable. */
  "consolidation-model-failed",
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
