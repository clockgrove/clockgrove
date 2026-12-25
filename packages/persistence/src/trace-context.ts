import { AsyncLocalStorage } from "node:async_hooks";

export interface TraceContext {
  readonly traceId: string;
  readonly commandId?: string;
  readonly spanId?: string | undefined;
}

const traces = new AsyncLocalStorage<TraceContext | undefined>();

export function currentTrace(): TraceContext | undefined {
  return traces.getStore();
}

/** Runs `work` in the trace `context`, or in none whatever trace its caller is in. */
export function withTrace<T>(context: TraceContext | undefined, work: () => T): T {
  return traces.run(context, work);
}

export function freshTraceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  // The low 64 bits also serve as a standalone W3C span id and must be nonzero.
  if (!bytes.subarray(8).some(Boolean)) bytes[15] = 1;
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
