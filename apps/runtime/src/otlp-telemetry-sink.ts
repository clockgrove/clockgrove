import {
  type ModerationJudgementEvent,
  moderationJudgementPoints,
  NO_TELEMETRY,
  type TelemetrySink,
} from "@clockgrove/application";
import { currentTrace } from "@clockgrove/persistence";
import { now } from "./clock.js";
import { worldModelGateway } from "./model-gateway-choice.js";

export interface OtlpTelemetryEnvironment {
  /** OTLP/HTTP base URL; `/v1/logs`, `/v1/metrics` and `/v1/traces` are appended. */
  readonly TELEMETRY_OTLP_ENDPOINT?: string;
  /**
   * Headers sent with every export, in `OTEL_EXPORTER_OTLP_HEADERS` form: comma-separated
   * `name=value` pairs, values percent-decoded, e.g. `Authorization=Basic%20<base64>`.
   */
  readonly TELEMETRY_OTLP_HEADERS?: string;
  /** The world's model gateway, named as the provider of its spans. */
  readonly MODEL_GATEWAY?: string;
}

/** The OTLP exporter default, `OTEL_EXPORTER_OTLP_TIMEOUT` = 10 s (OpenTelemetry SDK environment variables). */
export const OTLP_TIMEOUT_MS = 10_000;
const SCOPE = { name: "clockgrove.moderation" };
export const RESOURCE = {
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
export const keyValues = (record: Readonly<Record<string, Value>>): KeyValue[] =>
  Object.entries(record).map(([key, value]) => ({ key, value: anyValue(value) }));
export const nanos = (ms: number) => (BigInt(Math.round(ms)) * 1_000_000n).toString();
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

/**
 * The OTLP/HTTP JSON bodies of one judgement: one log record, its counter points and one span.
 * `provider` is the world gateway's, the only decision route moderation judges use.
 */
function otlpModerationBodies(event: ModerationJudgementEvent, nowMs: number, provider: string) {
  const trace = currentTrace();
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
                  traceId: trace?.traceId ?? randomHex(16),
                  parentSpanId: trace?.spanId,
                  spanId: randomHex(8),
                  name: event.model === null ? "chat" : `chat ${event.model}`,
                  kind: 3, // CLIENT
                  startTimeUnixNano: start,
                  endTimeUnixNano: end,
                  attributes: keyValues({
                    "gen_ai.operation.name": "chat",
                    "gen_ai.provider.name": provider,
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

/** Parses `OTEL_EXPORTER_OTLP_HEADERS` form; throws on a pair without a name or a bad value. */
function otlpHeaders(value: string | undefined): Headers {
  const headers = new Headers({ "content-type": "application/json" });
  if (value === undefined || value.trim() === "") return headers;
  try {
    for (const pair of value.split(",")) {
      const at = pair.indexOf("=");
      const name = pair.slice(0, at).trim();
      if (at === -1 || name === "") throw new Error("Invalid OTLP headers");
      // Headers refuses a name or value that is not a valid field, CR and LF included.
      headers.set(name, decodeURIComponent(pair.slice(at + 1).trim()));
    }
  } catch {
    throw new Error("Invalid OTLP headers");
  }
  return headers;
}

export function otlpExporter(environment: OtlpTelemetryEnvironment) {
  const base = environment.TELEMETRY_OTLP_ENDPOINT;
  if (!base) return undefined;
  let end = base.length;
  while (end > 0 && base[end - 1] === "/") end--;
  if (end === 0) return undefined;
  const endpoint = base.slice(0, end);
  const headers = otlpHeaders(environment.TELEMETRY_OTLP_HEADERS);
  return (path: string, body: unknown) =>
    fetch(`${endpoint}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      // One backend only: a redirect is dropped, never followed to another origin.
      redirect: "manual",
      signal: AbortSignal.timeout(OTLP_TIMEOUT_MS),
    });
}

/** Qualification awaits collector acceptance, unlike background moderation telemetry. */
export async function exportConsumerSpan(
  environment: OtlpTelemetryEnvironment,
  name: string,
  traceId: string,
  parentSpanId: string,
  start: number,
): Promise<void> {
  const post = otlpExporter(environment);
  if (!post) throw new Error("Missing OTLP exporter");
  const span = {
    name,
    traceId,
    parentSpanId,
    spanId: randomHex(8),
    kind: 5, // CONSUMER
    startTimeUnixNano: nanos(start),
    endTimeUnixNano: nanos(now()),
  };
  const response = await post("/v1/traces", {
    resourceSpans: [{ resource: RESOURCE, scopeSpans: [{ scope: { name }, spans: [span] }] }],
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("OTLP export failed");
  }
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || Array.isArray(result))
    throw new Error("Invalid OTLP response");
  if (!("partialSuccess" in result)) return;
  const partial = result.partialSuccess;
  if (!partial || typeof partial !== "object" || Array.isArray(partial))
    throw new Error("Invalid OTLP response");
  const rejected = "rejectedSpans" in partial ? partial.rejectedSpans : undefined;
  if (rejected !== undefined && rejected !== 0 && rejected !== "0")
    throw new Error("OTLP span rejected");
}

/**
 * Exports each event to one OTLP/HTTP JSON backend behind `background`, so a turn never awaits it.
 * No retries: a failed or timed-out export is dropped, since telemetry is not canonical. Unbound,
 * nothing is exported; with malformed headers, nothing is either.
 */
export function otlpTelemetrySink(
  environment: OtlpTelemetryEnvironment,
  background: (work: Promise<unknown>) => void,
): TelemetrySink {
  let post: ReturnType<typeof otlpExporter>;
  try {
    post = otlpExporter(environment);
  } catch {
    return NO_TELEMETRY;
  }
  if (!post) return NO_TELEMETRY;
  const { provider } = worldModelGateway(environment);
  return {
    emit(event) {
      try {
        const bodies = otlpModerationBodies(event, now(), provider);
        background(
          Promise.all(
            Object.entries(bodies).map(([path, body]) =>
              post(path, body)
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
