import type { ActorReplyShadowRecord } from "./actor-reply-shadow.js";
import { type RuntimeMetricPoint, type RuntimeMetrics, recordMetric } from "./metrics.js";
import type { ModerationShadowRecord } from "./moderation-shadow.js";

/**
 * One moderation judgement as contentless telemetry (issue 270): opaque IDs, closed codes and
 * numbers. It never carries the judged text, its input hash, the record's signature or evidence
 * commitment, or a raw principal ID; the principal appears only as a per-world pseudonym. Moderation
 * is observed, never an inline gate.
 */
export interface ModerationJudgementEvent {
  readonly name: "moderation.judgement";
  readonly source: "inbound" | "reply";
  readonly tenantId: string;
  readonly worldId: string;
  readonly actorId: string;
  readonly sessionId: string;
  /**
   * An engine-generated opaque ID correlating this judgement's log record and span. The client's
   * message ID is never exported: it is caller-chosen and could carry text, a hash or a principal.
   */
  readonly judgementId: string;
  readonly policyVersion: string;
  readonly modelAlias: string;
  readonly model: string | null;
  readonly status: ModerationShadowRecord["status"] | ActorReplyShadowRecord["status"];
  /** The inbound disposition; null on a reply or without an answer. */
  readonly disposition: ModerationShadowRecord["disposition"];
  /** The reply's severe answer; null inbound or without an answer. */
  readonly severe: boolean | null;
  /** The inbound injection answer; null on a reply or without an answer. */
  readonly injection: boolean | null;
  readonly categories: Readonly<Record<string, boolean | null>> | null;
  readonly confidenceBp: number | null;
  readonly latencyMs: number | null;
  readonly costMicrousd: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /** Present only when a pseudonym key is bound. */
  readonly principal?: { readonly pseudonym: string };
}
export type TelemetryEvent = ModerationJudgementEvent;

/**
 * Provider-neutral telemetry port. `emit` is synchronous and must never throw into its caller; an
 * adapter exports in the background and drops what it cannot deliver.
 */
export interface TelemetrySink {
  emit(event: TelemetryEvent): void;
}
export const NO_TELEMETRY: TelemetrySink = Object.freeze({ emit: () => undefined });
/** Keeps every event; for local runs and tests. */
export class InMemoryTelemetrySink implements TelemetrySink {
  readonly events: TelemetryEvent[] = [];
  emit(event: TelemetryEvent): void {
    this.events.push(event);
  }
}

export type ModerationJudgement =
  | {
      readonly source: "inbound";
      readonly tenantId: string;
      readonly worldId: string;
      readonly record: ModerationShadowRecord;
    }
  | { readonly source: "reply"; readonly record: ActorReplyShadowRecord };

/**
 * Lowercase hex HMAC-SHA-256, first 32 characters, of the JSON array
 * `["clockgrove.principal-pseudonym@1", tenantId, worldId, principalId]`: world and principal IDs
 * are scoped by tenant, and the JSON tuple keeps the three unambiguous.
 */
export async function principalPseudonym(
  key: string | undefined,
  tenantId: string,
  worldId: string,
  principalId: string,
): Promise<string | undefined> {
  if (!key) return undefined;
  const encoder = new TextEncoder();
  const hmac = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    hmac,
    encoder.encode(
      JSON.stringify(["clockgrove.principal-pseudonym@1", tenantId, worldId, principalId]),
    ),
  );
  return Array.from(new Uint8Array(mac).subarray(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Copies only the closed fields: the record's text hash, signature and detail are left behind. */
export function moderationJudgementEvent(
  judgement: ModerationJudgement,
  pseudonym: string | undefined,
): ModerationJudgementEvent {
  const { record } = judgement;
  const shared = {
    name: "moderation.judgement" as const,
    source: judgement.source,
    actorId: record.actorId,
    sessionId: record.sessionId,
    judgementId: crypto.randomUUID(),
    policyVersion: record.policyVersion,
    modelAlias: record.modelAlias,
    model: record.model,
    status: record.status,
    categories: record.categories ?? null,
    confidenceBp: record.confidenceBp,
    latencyMs: record.latencyMs,
    costMicrousd: record.costMicrousd,
    inputTokens: record.usage?.inputTokens ?? null,
    outputTokens: record.usage?.outputTokens ?? null,
    ...(pseudonym === undefined ? {} : { principal: { pseudonym } }),
  };
  return judgement.source === "inbound"
    ? {
        ...shared,
        tenantId: judgement.tenantId,
        worldId: judgement.worldId,
        disposition: judgement.record.disposition,
        severe: null,
        injection: judgement.record.injection,
      }
    : {
        ...shared,
        tenantId: judgement.record.tenantId,
        worldId: judgement.record.worldId,
        disposition: null,
        severe: judgement.record.severe,
        injection: null,
      };
}

/**
 * The counter points of one judgement: its outcome and, inbound, its injection answer. Only a
 * confident inbound answer (`picked`) counts as a disposition; everything else is unanswered.
 */
export function moderationJudgementPoints(event: ModerationJudgementEvent): RuntimeMetricPoint[] {
  const where = { tenantId: event.tenantId, worldId: event.worldId, value: 1 };
  if (event.source === "reply")
    return [
      {
        ...where,
        name: "moderation_judgements",
        label:
          event.status !== "judged" || event.severe === null
            ? "reply_unanswered"
            : event.severe
              ? "reply_severe"
              : "reply_clean",
      },
    ];
  const disposition = event.status === "picked" ? event.disposition : null;
  const answered = disposition !== null;
  return [
    {
      ...where,
      name: "moderation_judgements",
      label: disposition === null ? "inbound_unanswered" : (`inbound_${disposition}` as const),
    },
    {
      ...where,
      name: "moderation_injections",
      label:
        !answered || event.injection === null
          ? "unanswered"
          : event.injection
            ? "detected"
            : "clear",
    },
  ];
}

/**
 * Pseudonymizes, builds and emits one judgement and records its counter points. Never throws:
 * telemetry is not canonical.
 */
export async function emitModerationJudgement(input: {
  readonly judgement: ModerationJudgement;
  readonly principalId: string;
  readonly pseudonymKey: string | undefined;
  readonly sink: TelemetrySink;
  readonly metrics?: RuntimeMetrics;
}): Promise<void> {
  try {
    const { judgement } = input;
    const { tenantId, worldId } = judgement.source === "inbound" ? judgement : judgement.record;
    const event = moderationJudgementEvent(
      judgement,
      await principalPseudonym(input.pseudonymKey, tenantId, worldId, input.principalId),
    );
    for (const point of moderationJudgementPoints(event)) recordMetric(input.metrics, point);
    input.sink.emit(event);
  } catch {
    /* Telemetry is not canonical. */
  }
}
