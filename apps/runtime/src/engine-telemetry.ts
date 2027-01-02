import { principalPseudonym, type UsageAdmissionGrant } from "@clockgrove/application";
import {
  createModelGateway,
  type DecisionCallRecord,
  type ModelCallRecord,
  type ModelGateway,
  type ModelGatewayOptions,
} from "@clockgrove/model-gateway";
import { currentTrace, freshTraceId } from "@clockgrove/persistence";
import { now } from "./clock.js";
import { microdollars } from "./cost-totals.js";
import { worldModelGateway } from "./model-gateway-choice.js";
import {
  keyValues,
  nanos,
  type OtlpTelemetryEnvironment,
  otlpExporter,
  RESOURCE,
} from "./otlp-telemetry-sink.js";
import { playWait } from "./play-metrics.js";
import type { PlayObservation } from "./play-observation.js";

export interface EngineEnvironment extends OtlpTelemetryEnvironment {
  readonly TELEMETRY_PSEUDONYM_KEY?: string;
}

export interface EngineHost {
  readonly environment: EngineEnvironment;
  readonly retain: (work: Promise<unknown>) => void;
}

let environment: EngineEnvironment = {};
let retain: (work: Promise<unknown>) => void;

export function installEngineTelemetry(env: EngineEnvironment, schedule: typeof retain): void {
  environment = env;
  retain = schedule;
}

interface EngineSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string | undefined;
  startMs: number;
  outcome: string;
  worldId?: string | undefined;
  kind: "request" | "command" | "pass";
  gameStarted?: boolean;
}

const scope = { name: "clockgrove.engine" };
type Labels = Record<string, string>;
type Post = NonNullable<ReturnType<typeof otlpExporter>>;

function background(work: (post: Post) => Promise<void>, host?: EngineHost): void {
  try {
    const post = otlpExporter(host?.environment ?? environment);
    if (post) (host?.retain ?? retain)(work(post).catch(() => undefined));
  } catch {
    // A malformed binding or failed export cannot affect an owner or a paid call.
  }
}

function instruments(labels: Labels, startMs: number, endMs: number) {
  const metrics: object[] = [];
  const point = {
    attributes: keyValues(labels),
    startTimeUnixNano: nanos(startMs),
    timeUnixNano: nanos(endMs),
  };
  function sum(name: string, value: number | bigint | null | undefined, unit = "1") {
    if (value == null) return;
    metrics.push({
      name,
      unit,
      sum: {
        aggregationTemporality: 1,
        isMonotonic: true,
        dataPoints: [{ ...point, asInt: String(value) }],
      },
    });
    // Window sums must include even a series with just one event and no counter baseline.
    if (
      name === "clockgrove.visitor.reports" ||
      name === "clockgrove.play.calls" ||
      name === "clockgrove.model.calls" ||
      name === "clockgrove.model.cost_microusd" ||
      name === "clockgrove.games.started"
    ) {
      metrics.push({
        name: `${name}.event`,
        gauge: {
          dataPoints: [
            {
              attributes: point.attributes,
              timeUnixNano: point.timeUnixNano,
              asInt: String(value),
            },
          ],
        },
      });
    }
  }
  function histogram(name: string, value: number, unit = "s") {
    // One observation per delta. OTLP permits a single bucket with no explicit bounds.
    metrics.push({
      name,
      unit,
      histogram: {
        aggregationTemporality: 1,
        dataPoints: [{ ...point, count: "1", sum: value, bucketCounts: ["1"] }],
      },
    });
  }
  return { metrics, sum, histogram };
}

async function send(post: Post, span: object | null, metrics: object[]) {
  const requests = [];
  if (span)
    requests.push(
      post("/v1/traces", {
        resourceSpans: [{ resource: RESOURCE, scopeSpans: [{ scope, spans: [span] }] }],
      }),
    );
  if (metrics.length)
    requests.push(
      post("/v1/metrics", {
        resourceMetrics: [{ resource: RESOURCE, scopeMetrics: [{ scope, metrics }] }],
      }),
    );
  await Promise.all(requests.map(async (request) => (await request).body?.cancel()));
}

/** Signal a newly filed report without exposing visitors or review evidence. */
export function observeVisitorReport(worldId: string): void {
  background(async (post) => {
    const time = now();
    const { metrics, sum } = instruments({ "clockgrove.world.id": worldId }, time, time);
    sum("clockgrove.visitor.reports", 1);
    await send(post, null, metrics);
  });
}

export function observePlay(event: PlayObservation): void {
  background(async (post) => {
    const { worldId, kind, outcome, startMs, endMs, modelMs } = event;
    const labels = {
      "clockgrove.world.id": worldId,
      "clockgrove.play.kind": kind,
      "clockgrove.play.outcome": outcome,
    };
    const { metrics, sum, histogram } = instruments(labels, startMs, endMs);
    const elapsed = endMs - startMs;
    sum("clockgrove.play.calls", 1);
    histogram("clockgrove.play.duration", elapsed / 1000);
    histogram("clockgrove.play.world.duration", (elapsed - modelMs) / 1000);
    histogram("clockgrove.play.model.duration", modelMs / 1000);
    metrics.push({
      name: "clockgrove.play.duration.ms.event",
      gauge: {
        dataPoints: [
          {
            attributes: keyValues(labels),
            timeUnixNano: nanos(endMs),
            asDouble: elapsed,
          },
        ],
      },
    });
    await send(post, null, metrics);
  });
}

export function observeBudgets({
  admission,
  budgetSnapshots,
}: Pick<UsageAdmissionGrant, "budgetSnapshots"> & {
  admission: Pick<UsageAdmissionGrant["admission"], "worldId" | "category">;
}): void {
  if (!budgetSnapshots) return;
  background(async (post) => {
    const timeUnixNano = nanos(now());
    const quantities = {
      calls: "calls",
      inputTokens: "input_tokens",
      outputTokens: "output_tokens",
    };
    const gauges = new Map<
      string,
      { attributes: ReturnType<typeof keyValues>; timeUnixNano: string; asInt: string }[]
    >();
    for (const budget of budgetSnapshots) {
      const attributes = keyValues({
        "clockgrove.world.id": admission.worldId,
        "clockgrove.scope": budget.scope,
        "clockgrove.category": admission.category,
      });
      for (const field of ["limit", "use"] as const) {
        const name = `clockgrove.budget.${quantities[budget.quantity]}.${budget.period}.${field}`;
        const points = gauges.get(name) ?? [];
        points.push({ attributes, timeUnixNano, asInt: budget[field] });
        gauges.set(name, points);
      }
    }
    await send(
      post,
      null,
      Array.from(gauges, ([name, dataPoints]) => ({ name, gauge: { dataPoints } })),
    );
  });
}

export function engineSpan(event: EngineSpan, host?: EngineHost): void {
  background(async (post) => {
    const end = Math.max(event.startMs, now());
    const labels = {
      ...(event.worldId === undefined ? {} : { "clockgrove.world.id": event.worldId }),
      "clockgrove.outcome": event.outcome,
    };
    const { metrics, sum, histogram } = instruments(labels, event.startMs, end);
    if (event.kind === "command") {
      sum("clockgrove.commands", 1);
      if (event.gameStarted && event.worldId) {
        const games = instruments({ "clockgrove.world.id": event.worldId }, event.startMs, end);
        games.sum("clockgrove.games.started", 1);
        metrics.push(...games.metrics);
      }
      histogram("clockgrove.command.duration", (end - event.startMs) / 1000);
    }
    await send(
      post,
      {
        traceId: event.traceId,
        spanId: event.spanId,
        parentSpanId: event.parentSpanId,
        name: event.name,
        kind: event.kind === "request" ? 2 : 1,
        startTimeUnixNano: nanos(event.startMs),
        endTimeUnixNano: nanos(end),
        attributes: keyValues(labels),
        status: event.outcome === "failed" ? { code: 2 } : {},
      },
      metrics,
    );
  }, host);
}

type Call = ModelCallRecord | DecisionCallRecord;

interface AdapterCall {
  operation: "embeddings" | "transcription";
  model: string;
  responseModel: string | undefined;
  worldId: string | undefined;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: null;
  costMicrousd: null;
}

export async function observeAdapter<T extends { model: string; inputTokens?: number | null }>(
  operation: AdapterCall["operation"],
  model: string,
  invoke: () => Promise<T>,
  worldId?: string,
): Promise<T> {
  const start = now();
  let result: T | undefined;
  try {
    result = await playWait("modelMs", invoke);
    return result;
  } finally {
    modelCall(
      operation === "embeddings" ? "memory.embedding" : "ingestion.transcription",
      undefined,
      {
        operation,
        model,
        responseModel: result?.model,
        worldId,
        latencyMs: Math.max(0, now() - start),
        inputTokens: result?.inputTokens ?? null,
        outputTokens: null,
        costMicrousd: null,
      },
      result === undefined,
    );
  }
}

function modelCall(
  feature: string,
  traceId: string | undefined,
  record: Call | AdapterCall,
  failed: boolean,
) {
  background(async (post) => {
    const trace = currentTrace();
    const id = traceId ?? trace?.traceId ?? freshTraceId();
    const end = now();
    const operation = "operation" in record ? record.operation : "chat";
    const attribution = "attribution" in record ? record.attribution : undefined;
    const worldId = "worldId" in record ? record.worldId : record.attribution.worldId;
    const attempts = "attempts" in record ? record.attempts : [];
    const last = attempts.at(-1);
    const route = "attempts" in record ? last : record;
    const model = route?.model;
    // An unmetered attempt (e.g. a 503) must not suppress a fallback's reported usage.
    function reported(
      key:
        | "inputTokens"
        | "outputTokens"
        | "cachedInputTokens"
        | "cacheWriteInputTokens"
        | "reasoningTokens",
    ) {
      if (!("attempts" in record))
        return key === "inputTokens" || key === "outputTokens" ? record[key] : undefined;
      let total: number | undefined;
      for (const attempt of attempts) {
        const value = attempt[key];
        if (value != null) total = (total ?? 0) + value;
      }
      return total;
    }
    const input = reported("inputTokens");
    const output = reported("outputTokens");
    let duration = "latencyMs" in record ? record.latencyMs : 0;
    let firstText: number | undefined;
    for (const attempt of attempts) {
      if (firstText === undefined && attempt.firstByteMs !== null)
        firstText = duration + attempt.firstByteMs;
      duration += attempt.latencyMs;
    }
    const labels = {
      ...(worldId === undefined ? {} : { "clockgrove.world.id": worldId }),
      "clockgrove.feature": feature,
      "clockgrove.outcome": failed ? "failed" : "succeeded",
      ...(model ? { "gen_ai.request.model": model } : {}),
    };
    const { metrics, sum, histogram } = instruments(labels, end - duration, end);
    const calls = instruments(
      {
        ...labels,
        "clockgrove.cost.unknown": String(record.costMicrousd === null),
        ...("alias" in record
          ? {
              "clockgrove.alias": record.alias,
              "clockgrove.fallback": String("decision" in record && record.decision === "fallback"),
            }
          : {}),
      },
      end - duration,
      end,
    );
    calls.sum("clockgrove.model.calls", 1);
    metrics.push(...calls.metrics);
    if (failed) sum("clockgrove.model.failures", 1);
    sum("clockgrove.model.cost_microusd", record.costMicrousd, "{microdollar}");
    histogram("gen_ai.client.operation.duration", duration / 1000);
    if (firstText !== undefined) histogram("clockgrove.model.time_to_first_text", firstText / 1000);
    if (input != null && (output != null || operation === "embeddings"))
      histogram("gen_ai.client.token.usage", input + (output ?? 0), "{token}");
    sum("clockgrove.model.tokens.input", input, "{token}");
    sum("clockgrove.model.tokens.output", output, "{token}");
    sum("clockgrove.model.tokens.cached_input", reported("cachedInputTokens"), "{token}");
    sum("clockgrove.model.tokens.cache_write_input", reported("cacheWriteInputTokens"), "{token}");
    sum("clockgrove.model.tokens.reasoning", reported("reasoningTokens"), "{token}");

    const pseudonym =
      attribution?.principalId &&
      (await principalPseudonym(
        environment.TELEMETRY_PSEUDONYM_KEY,
        attribution.tenantId,
        attribution.worldId,
        attribution.principalId,
      ));
    await send(
      post,
      {
        traceId: id,
        spanId: freshTraceId().slice(-16),
        parentSpanId: trace?.traceId === id ? trace.spanId : undefined,
        name: model ? `${operation} ${model}` : operation,
        kind: 3,
        startTimeUnixNano: nanos(end - duration),
        endTimeUnixNano: nanos(end),
        attributes: keyValues({
          ...labels,
          "gen_ai.operation.name": operation,
          ...(last ||
          "providerCalled" in record ||
          ("operation" in record && !model?.startsWith("scripted"))
            ? { "gen_ai.provider.name": last?.provider ?? worldModelGateway(environment).provider }
            : {}),
          ...(route?.responseModel ? { "gen_ai.response.model": route.responseModel } : {}),
          ...(input == null ? {} : { "gen_ai.usage.input_tokens": input }),
          ...(output == null ? {} : { "gen_ai.usage.output_tokens": output }),
          ...(pseudonym ? { "principal.pseudonym": pseudonym } : {}),
        }),
        status: failed ? { code: 2 } : {},
      },
      metrics,
    );
  });
}

export function observeGateway(feature: string, gateway: ModelGateway): ModelGateway {
  function observeAdmission<T extends Parameters<ModelGateway["stream"]>[0]>(request: T): T {
    if (!request.admitFallback) return request;
    return {
      ...request,
      // A rejected admission delivers the settled record here and throws without an outcome.
      async onAdmissionError(record: ModelCallRecord) {
        modelCall(feature, request.attribution.traceId, record, true);
        await request.onAdmissionError?.(record);
      },
    };
  }

  async function observe<T extends { status: string; record: Call }>(
    traceId: string | undefined,
    invoke: () => Promise<T>,
  ) {
    const outcome = await playWait("modelMs", invoke);
    modelCall(feature, traceId, outcome.record, outcome.status === "failed");
    return outcome;
  }
  return {
    inspect: gateway.inspect,
    stream: (request, signal, onText) =>
      observe(request.attribution.traceId, () =>
        gateway.stream(observeAdmission(request), signal, onText),
      ),
    generateObject: (request, signal) =>
      observe(request.attribution.traceId, () =>
        gateway.generateObject(observeAdmission(request), signal),
      ),
    decide: (request, signal) =>
      observe(request.attribution.traceId, () => gateway.decide(request, signal)),
  };
}

export function engineGateway(feature: string, options: ModelGatewayOptions): ModelGateway {
  return observeGateway(feature, createModelGateway({ ...options, decisionFeature: feature }));
}

export function observeReportedCalls(
  worldId: string,
  calls: readonly { costUsd: number | null }[],
  host?: EngineHost,
): void {
  background(async (post) => {
    const time = now();
    const labels = { "clockgrove.world.id": worldId };
    const { metrics, sum } = instruments(labels, time, time);
    let unknown = 0;
    let cost = 0n;
    for (const call of calls) {
      if (call.costUsd === null) unknown++;
      else cost += BigInt(microdollars(call.costUsd));
    }
    const known = calls.length - unknown;
    // Submitted USD totals can exceed the OTLP signed integer range.
    if (known && cost <= 9223372036854775807n)
      sum("clockgrove.model.cost_microusd", cost, "{microdollar}");
    for (const missing of [false, true]) {
      const count = missing ? unknown : known;
      if (!count) continue;
      const batch = instruments(
        { ...labels, "clockgrove.cost.unknown": String(missing) },
        time,
        time,
      );
      batch.sum("clockgrove.model.calls", count);
      metrics.push(...batch.metrics);
    }
    await send(post, null, metrics);
  }, host);
}
