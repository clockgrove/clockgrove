import {
  type ModerationJudgementEvent,
  moderationJudgementPoints,
  NO_TELEMETRY,
  type TelemetrySink,
} from "@clockgrove/application";
import { now } from "./clock.js";

export interface OtlpTelemetryEnvironment {
  /** OTLP/HTTP base URL; `/v1/logs`, `/v1/metrics` and `/v1/traces` are appended. */
  readonly TELEMETRY_OTLP_ENDPOINT?: string;
  readonly TELEMETRY_OTLP_TOKEN?: string;
}

/** The OTLP exporter default, `OTEL_EXPORTER_OTLP_TIMEOUT` = 10 s (OpenTelemetry SDK environment variables). */
export const OTLP_TIMEOUT_MS = 10_000;
/** The only decision route moderation judges use (`moderationShadowDecider`). */
const PROVIDER = "vercel-ai-gateway";
const SCOPE = { name: "clockgrove.moderation" };
const RESOURCE = {
  attributes: [{ key: "service.name", value: { stringValue: "clockgrove-runtime" } }],
};

type Value = string | number | boolean | null | Readonly<Record<string, boolean | null>>;
type AnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }
  | { kvlistValue: { values: KeyValue[] } }
  | Record<string, never>;
interface KeyValue {
  key: string;
  value: AnyValue;
}

const anyValue = (value: Value): AnyValue =>
  value === null
    ? {}
    : typeof value === "string"
      ? { stringValue: value }
      : typeof value === "boolean"
        ? { boolValue: value }
        : typeof value === "number"
          ? Number.isInteger(value)
            ? { intValue: String(value) }
            : { doubleValue: value }
          : { kvlistValue: { values: keyValues(value) } };
const keyValues = (record: Readonly<Record<string, Value>>): KeyValue[] =>
  Object.entries(record).map(([key, value]) => ({ key, value: anyValue(value) }));
const nanos = (ms: number) => (BigInt(Math.round(ms)) * 1_000_000n).toString();
const randomHex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** The closed log attributes of one judgement; shared by its span. */
function judgementAttributes(event: ModerationJudgementEvent): Record<string, Value> {
  return {
    "clockgrove.moderation.source": event.source,
    "clockgrove.tenant.id": event.tenantId,
    "clockgrove.world.id": event.worldId,
    "clockgrove.actor.id": event.actorId,
    "clockgrove.session.id": event.sessionId,
    "clockgrove.judgement.id": event.judgementId,
    "clockgrove.moderation.policy_version": event.policyVersion,
    "clockgrove.moderation.model_alias": event.modelAlias,
    "clockgrove.moderation.model": event.model,
    "clockgrove.moderation.status": event.status,
    "clockgrove.moderation.disposition": event.disposition,
    "clockgrove.moderation.severe": event.severe,
    "clockgrove.moderation.injection": event.injection,
    "clockgrove.moderation.categories": event.categories,
    "clockgrove.moderation.confidence_bp": event.confidenceBp,
    "clockgrove.moderation.latency_ms": event.latencyMs,
    "clockgrove.moderation.cost_microusd": event.costMicrousd,
    ...(event.principal === undefined ? {} : { "principal.pseudonym": event.principal.pseudonym }),
  };
}

/** The OTLP/HTTP JSON bodies of one judgement: one log record, its counter points and one span. */
function otlpModerationBodies(event: ModerationJudgementEvent, nowMs: number) {
  const start = nanos(nowMs - (event.latencyMs ?? 0));
  const end = nanos(nowMs);
  const attributes = judgementAttributes(event);
  return {
    "/v1/logs": {
      resourceLogs: [
        {
          resource: RESOURCE,
          scopeLogs: [
            {
              scope: SCOPE,
              logRecords: [
                {
                  timeUnixNano: end,
                  observedTimeUnixNano: end,
                  severityNumber: 9,
                  severityText: "INFO",
                  eventName: event.name,
                  body: { stringValue: event.name },
                  attributes: keyValues(attributes),
                },
              ],
            },
          ],
        },
      ],
    },
    "/v1/metrics": {
      resourceMetrics: [
        {
          resource: RESOURCE,
          scopeMetrics: [
            {
              scope: SCOPE,
              metrics: moderationJudgementPoints(event).map((point) => ({
                name: point.name,
                unit: "{judgement}",
                sum: {
                  aggregationTemporality: 1, // DELTA
                  isMonotonic: true,
                  dataPoints: [
                    {
                      attributes: keyValues({
                        "clockgrove.tenant.id": point.tenantId,
                        "clockgrove.world.id": point.worldId,
                        "clockgrove.label": point.label,
                      }),
                      startTimeUnixNano: start,
                      timeUnixNano: end,
                      asInt: String(point.value),
                    },
                  ],
                },
              })),
            },
          ],
        },
      ],
    },
    "/v1/traces": {
      resourceSpans: [
        {
          resource: RESOURCE,
          scopeSpans: [
            {
              scope: SCOPE,
              spans: [
                {
                  traceId: randomHex(16),
                  spanId: randomHex(8),
                  name: event.model === null ? "chat" : `chat ${event.model}`,
                  kind: 3, // CLIENT
                  startTimeUnixNano: start,
                  endTimeUnixNano: end,
                  attributes: keyValues({
                    "gen_ai.operation.name": "chat",
                    "gen_ai.provider.name": PROVIDER,
                    ...(event.model === null ? {} : { "gen_ai.request.model": event.model }),
                    "gen_ai.agent.id": event.actorId,
                    "gen_ai.conversation.id": event.sessionId,
                    ...(event.inputTokens === null
                      ? {}
                      : { "gen_ai.usage.input_tokens": event.inputTokens }),
                    ...(event.outputTokens === null
                      ? {}
                      : { "gen_ai.usage.output_tokens": event.outputTokens }),
                    ...attributes,
                  }),
                  status: event.status === "failed" ? { code: 2 } : {},
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

/**
 * Exports each event to one OTLP/HTTP JSON backend behind `background`, so a turn never awaits it.
 * No retries: a failed or timed-out export is dropped, since telemetry is not canonical. Unbound,
 * nothing is exported.
 */
export function otlpTelemetrySink(
  environment: OtlpTelemetryEnvironment,
  background: (work: Promise<unknown>) => void,
): TelemetrySink {
  const endpoint = environment.TELEMETRY_OTLP_ENDPOINT?.replace(/\/+$/, "");
  if (!endpoint) return NO_TELEMETRY;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(environment.TELEMETRY_OTLP_TOKEN
      ? { authorization: `Bearer ${environment.TELEMETRY_OTLP_TOKEN}` }
      : {}),
  };
  return {
    emit(event) {
      try {
        const bodies = otlpModerationBodies(event, now());
        background(
          Promise.all(
            Object.entries(bodies).map(([path, body]) =>
              fetch(`${endpoint}${path}`, {
                method: "POST",
                headers,
                body: JSON.stringify(body),
                // One backend only: a redirect is dropped, never followed to another origin.
                redirect: "manual",
                signal: AbortSignal.timeout(OTLP_TIMEOUT_MS),
              })
                .then((response) => response.body?.cancel())
                .catch(() => undefined),
            ),
          ),
        );
      } catch {
        /* Dropped: telemetry is not canonical. */
      }
    },
  };
}
