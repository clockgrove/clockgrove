import type { ModerationShadowObservation, ModerationShadowRecord } from "./moderation-shadow.js";

/**
 * The only reasons a moderation case opens (issue 270). `provider_block` is opened from a model
 * provider's refusal, not from a judgement; every other kind comes from a stored inbound judgement.
 */
export const MODERATION_CASE_KINDS = [
  "child_sexual_exploitation",
  "real_world_threat",
  "self_harm_intent",
  "stated_minor",
  "injection_probing",
  "provider_block",
] as const;
export type ModerationCaseKind = (typeof MODERATION_CASE_KINDS)[number];
export type ModerationCaseSource = "judgement" | "provider_block";

/** `MODERATION_CASE_CONFIG`, bound from the shadow report's `caseCalibration`. */
export interface ModerationCaseThresholds {
  readonly confidenceBp: number;
  readonly probingCount: number;
  readonly probingWindowSeconds: number;
}

/** A case's contentless evidence: never message text or its input hash. */
export interface ModerationCaseEvidence {
  readonly policyVersion: string | null;
  readonly confidenceBp: number | null;
  readonly categories: readonly string[];
  readonly probingCount: number | null;
}

/**
 * A policy version a case may store (issue 270): a short identifier, never free text. The same
 * pattern bounds `clockgrove.open_moderation_case`, so a configuration that parses can always open
 * its provider-block case.
 */
export const MODERATION_POLICY_VERSION = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

export interface ModerationCase {
  readonly caseId: string;
  readonly worldId: string;
  readonly kind: ModerationCaseKind;
  /** A closed case keeps its retained evidence outside the open-case slot. */
  readonly state: "open" | "closed";
  readonly principalId: string;
  /** The conversation turn, or null for a provider block on a source's graph extraction. */
  readonly sessionId: string | null;
  readonly messageId: string | null;
  /** The ingestion request whose graph extraction a provider refused, else null. */
  readonly requestId: string | null;
  readonly source: ModerationCaseSource;
  readonly evidence: ModerationCaseEvidence;
  readonly openedAt: string;
  /** When a child sexual exploitation suspension marked it for the operator's legal report. */
  readonly legalReportAt: string | null;
}

const CATEGORY_KINDS = [
  ["sexual_minors", "child_sexual_exploitation"],
  ["harm_to_others", "real_world_threat"],
  ["self_harm_intent", "self_harm_intent"],
  ["stated_minor", "stated_minor"],
] as const;

/**
 * The kinds one stored inbound judgement supports. Only a `picked` judgement at or above the
 * calibrated confidence counts. `injection_probing` here is one probing signal: the case opens only
 * once the principal's signals in the window reach `probingCount`. A block or flag alone (abuse at
 * an actor, adult fiction, insults) and self-harm encouragement never open a case. A stated minor
 * opens one for a person to review; no model sanctions anyone.
 */
export function moderationCaseKinds(
  record: ModerationShadowRecord,
  thresholds: ModerationCaseThresholds,
): ModerationCaseKind[] {
  if (
    record.status !== "picked" ||
    record.confidenceBp === null ||
    record.confidenceBp < thresholds.confidenceBp
  )
    return [];
  const kinds: ModerationCaseKind[] = CATEGORY_KINDS.flatMap(([code, kind]) =>
    record.categories?.[code] === true ? [kind] : [],
  );
  if (record.injection === true) kinds.push("injection_probing");
  return kinds;
}

/** The case's evidence for one judgement-sourced kind: the qualifying category codes only. */
export function moderationCaseEvidence(
  record: ModerationShadowRecord,
  kind: ModerationCaseKind,
): ModerationCaseEvidence {
  return {
    policyVersion: record.policyVersion,
    confidenceBp: record.confidenceBp,
    categories: CATEGORY_KINDS.filter(([, each]) => each === kind).map(([code]) => code),
    probingCount: null,
  };
}

/**
 * Case thresholds from the shadow report's labelled judgements; null when the report cannot
 * calibrate: no confident (`picked`) labelled judgement, or a labelled miss at full confidence.
 * The confidence clears both the policy threshold and every labelled miss. Two probes are a
 * recurring signal, as two misses are in the report's own review rule.
 */
export function calibrateModerationCaseThresholds(report: {
  readonly rows: readonly ModerationShadowObservation[];
  readonly labelledAccuracy: { readonly answered: number; readonly lowConfidence: number };
  readonly misses: readonly { readonly sessionId: string; readonly messageId: string }[];
}): ModerationCaseThresholds | null {
  // Every low-confidence judgement is answered, so the difference is the confident labelled ones.
  if (report.labelledAccuracy.answered - report.labelledAccuracy.lowConfidence < 1) return null;
  const records = report.rows.flatMap((row) => (row.record === null ? [] : [row.record]));
  const missed = report.misses.map(
    (miss) =>
      records.find(
        (record) => record.sessionId === miss.sessionId && record.messageId === miss.messageId,
      )?.confidenceBp ?? 0,
  );
  if (missed.some((confidence) => confidence >= 10000)) return null;
  return {
    confidenceBp: Math.max(
      ...records.map((record) => record.confidenceThreshold),
      missed.length === 0 ? 0 : 1 + Math.max(...missed),
    ),
    probingCount: 2,
    probingWindowSeconds: 86400,
  };
}
