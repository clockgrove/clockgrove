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
