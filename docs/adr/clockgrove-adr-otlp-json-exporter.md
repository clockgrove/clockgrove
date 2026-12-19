# ADR: OTLP/HTTP JSON Exporter Written by the Runtime

**Status:** Proposed  
**Version:** 1.1
**Date:** December 18, 2026
**Applies to:** implementation Wave 9 and later (the runtime's `TELEMETRY_OTLP_ENDPOINT` setting)  
**Scope:** Contentless moderation and engine telemetry exported from the world runtime (issues 270 and 1543)

---

## Decision

The runtime encodes and sends its moderation telemetry through `apps/runtime/src/otlp-telemetry-sink.ts`. Behind the provider-neutral `TelemetrySink` port (`packages/application/src/moderation-telemetry.ts`), each judgement becomes one OTLP/HTTP JSON request each to `<endpoint>/v1/logs`, `/v1/metrics` (a delta, monotonic integer sum) and `/v1/traces` (one span with OpenTelemetry GenAI attributes). It waits at most 10,000 ms, the OTLP exporter default (`OTEL_EXPORTER_OTLP_TIMEOUT`), retries nothing and drops a failed export, because telemetry is not canonical.

## What we looked at

- **`@opentelemetry/sdk-trace-base`, `sdk-logs`, `sdk-metrics` with the `exporter-*-otlp-http` packages:** the official path. Three SDKs, their processors, readers and resource detection, plus the shared OTLP transformer, enter the lockfile and the supply-chain review. The runtime would then hold global providers and batch processors across Durable Object requests for one event per judgement. The batching, periodic metric readers and context propagation are what it would use least: a Worker's background work ends with `waitUntil`, not with a timer.
- **`@microlabs/otel-cf-workers`:** fits Workers, but instruments the whole `fetch` handler and Durable Object globally. It exports more than the closed event this issue allows, and the issue allows nothing else to leave.

## General traces (issue 1543)

Keep the JSON adapter for general traces. Reconsidering the official SDK, an isolate-wide
metric reader can combine different requests and defer export past the lifetime of the
request that owns the work. A provider per event would instead need explicit collection and
shutdown for every owner RPC. Automatic instrumentation would also put request details
outside the runtime's field allowlist. Neither fits the closed, request-scoped export.

`apps/runtime/src/engine-telemetry.ts` projects each completed operation to fixed fields,
reuses the existing OTLP transport and registers each export with `waitUntil`. A trace can
cross isolates without a shared buffer. Delta points stand on their own even when a span
is lost. The [runtime runbook](../runbooks/runtime.md#engine-telemetry) pins the GenAI
conventions and documents the restricted dimensions. Reconsider an SDK if the runtime
gains a collector with a lifetime independent of Worker requests.

## Engine fields and metrics

Scope `clockgrove.engine` sends spans and metric points with the same endpoint, timeout and
drop policy as moderation. Each logical gateway call includes its fallback attempts. Only
the existing per-world HMAC can identify a principal on a model span, and only when the
pseudonym key is bound.

The pin is OpenTelemetry semantic conventions **v1.37.0**, Development
([GenAI spans](https://github.com/open-telemetry/semantic-conventions/blob/v1.37.0/docs/gen-ai/gen-ai-spans.md),
[GenAI metrics](https://github.com/open-telemetry/semantic-conventions/blob/v1.37.0/docs/gen-ai/gen-ai-metrics.md)).
A `chat` span records the configured `gen_ai.request.model`, reported `gen_ai.response.model`,
`gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` when known. Never export messages,
prompts, completions, names or request bodies.

Build totals from delta sums. Command and model metrics use subsets of `clockgrove.world.id`,
`clockgrove.feature`, `gen_ai.request.model` (final route) and `clockgrove.outcome`.
Token kinds use distinct counters to avoid an extra dimension. Missing observations are
omitted. Counts sum reported usage across attempts, including partial reporting.

- Sums include `clockgrove.commands`, `clockgrove.model.calls`, `clockgrove.model.failures`
  and `clockgrove.model.cost_microusd` (microdollars). The call count adds
  `clockgrove.cost.unknown` and, for routed calls, the requested `clockgrove.alias` and
  `clockgrove.fallback`. Both flags are strings (`true` or `false`).
- `clockgrove.games.started` counts successful new private games by `clockgrove.world.id` alone.
- Settled private game completions contribute model calls and known costs. Calls, costs and
  starts also emit gauges named by appending `.event` to each sum name, with identical labels
  and values. Rules use `sum_over_time` to include isolated samples without a counter baseline.
  Events sharing a series and millisecond can coalesce in Prometheus.
- Admission and settlement sample unitless gauges `clockgrove.budget.<quantity>.<period>.limit` and
  `clockgrove.budget.<quantity>.<period>.use`. The name identifies the quantity (`calls`,
  `input_tokens` or `output_tokens`) and period (UTC `day` or `total`). Only
  `clockgrove.world.id`, `clockgrove.scope` and `clockgrove.category` label the points.
  Each series reports the highest active utilization with its corresponding limit.
- `clockgrove.model.tokens.` counters end in `input`, `output`, `cached_input`,
  `cache_write_input` and `reasoning`. The last three are subsets. The
  `gen_ai.client.token.usage` histogram observes input plus output when both are reported.
- Duration histograms use seconds. `clockgrove.command.duration` measures command work,
  `gen_ai.client.operation.duration` sums attempt latency and
  `clockgrove.model.time_to_first_text` includes prior attempts.

## Grafana Cloud engine alerts

The stack owner installs [mimirtool](https://grafana.com/docs/mimir/latest/manage/tools/mimirtool/)
and exports the stack's Metrics Authentication Settings URL as `MIMIR_ADDRESS`, its Prometheus
user ID as both `MIMIR_API_USER` and `MIMIR_TENANT_ID`, and a Cloud access policy token with
Rules read and write access as `MIMIR_API_KEY`. Load the
[Prometheus rules](../../ops/grafana/alerts.yml) with the
[runtime command](../runbooks/runtime.md#engine-telemetry). This replaces the `clockgrove-engine` group in the filename-derived `alerts` namespace.
Use Grafana Cloud's default OTLP name conversion and cumulative counters from engine deltas.
Route these data source-managed alerts through the stack's notification policy.

- Budget use above 80% is evaluated on admission and settlement snapshots for the current period.
- Known model cost per game started over 24 hours is compared per world with the preceding
  seven days. More than twice that mean alerts. Both windows need game starts.
- Unknown cost above 5% of a world's model calls in an hour and fallback service above
  half of an alias's calls in 15 minutes alert independently.
