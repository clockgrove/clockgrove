import { MAX_ID_OCTETS } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import { currentTrace, freshTraceId, type TraceContext } from "@clockgrove/persistence";

// Gateways and deciders can outlive the request that constructed them.
export function modelTrace(): TraceContext {
  return currentTrace() ?? { traceId: freshTraceId() };
}

export function consolidationTrace(): TraceContext {
  const context = currentTrace();
  return context?.commandId === undefined ? { traceId: freshTraceId() } : context;
}

// Composite IDs can exceed the accounting column's byte limit even when each part fits.
export function featureCallId(id: string): string {
  const bytes = new TextEncoder().encode(id);
  return bytes.byteLength <= MAX_ID_OCTETS ? id : `sha256:${sha256Hex(bytes)}`;
}
