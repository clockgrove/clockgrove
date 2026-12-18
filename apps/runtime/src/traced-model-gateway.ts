import { sha256Hex } from "@clockgrove/kernel";
import { currentTrace, freshTraceId, type TraceContext } from "@clockgrove/persistence";

// Gateways and deciders can outlive the request that constructed them.
export function modelTrace(): TraceContext {
  return currentTrace() ?? freshModelTrace();
}

export function freshModelTrace(): TraceContext {
  return { traceId: freshTraceId() };
}

// Composite IDs can exceed the accounting column's byte limit even when each part fits.
export function featureCallId(id: string): string {
  const bytes = new TextEncoder().encode(id);
  return bytes.byteLength <= 1024 ? id : `sha256:${sha256Hex(bytes)}`;
}
