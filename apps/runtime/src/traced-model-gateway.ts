import { currentTrace, freshTraceId, type TraceContext } from "@clockgrove/persistence";

// Gateways and deciders can outlive the request that constructed them.
export function modelTrace(): TraceContext {
  return currentTrace() ?? { traceId: freshTraceId() };
}
