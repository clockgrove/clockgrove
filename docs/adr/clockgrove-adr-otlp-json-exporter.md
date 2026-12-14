# ADR: OTLP/HTTP JSON Exporter Written by the Runtime

**Status:** Proposed  
**Version:** 1.0  
**Date:** December 13, 2026  
**Applies to:** implementation Wave 9 and later (the runtime's `TELEMETRY_OTLP_ENDPOINT` setting)  
**Scope:** Contentless moderation telemetry exported from the world runtime (issue 270)

---

## Decision

The runtime encodes and sends its moderation telemetry itself, in `apps/runtime/src/otlp-telemetry-sink.ts`, about two hundred lines, rather than through the OpenTelemetry JavaScript SDK. Behind the provider-neutral `TelemetrySink` port (`packages/application/src/moderation-telemetry.ts`), each judgement becomes one OTLP/HTTP JSON request each to `<endpoint>/v1/logs`, `/v1/metrics` (a delta, monotonic integer sum) and `/v1/traces` (one span with OpenTelemetry GenAI attributes). It waits at most 10,000 ms, the OTLP exporter default (`OTEL_EXPORTER_OTLP_TIMEOUT`), retries nothing and drops a failed export, because telemetry is not canonical.

## What we looked at

- **`@opentelemetry/sdk-trace-base`, `sdk-logs`, `sdk-metrics` with the `exporter-*-otlp-http` packages:** the official path. Three SDKs, their processors, readers and resource detection, plus the shared OTLP transformer, enter the lockfile and the supply-chain review. The runtime would then hold global providers and batch processors across Durable Object requests for one event per judgement. The batching, periodic metric readers and context propagation are what it would use least: a Worker's background work ends with `waitUntil`, not with a timer.
- **`@microlabs/otel-cf-workers`:** fits Workers, but instruments the whole `fetch` handler and Durable Object globally. It exports more than the closed event this issue allows, and the issue allows nothing else to leave.

None fits without an unwanted dependency tree for three small request bodies, so the exception applies. OTLP/JSON is a stable public wire format. Revisit this when the runtime exports general traces, which would justify the SDK.
