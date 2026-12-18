import { AsyncLocalStorage } from "node:async_hooks";

export interface TraceContext {
  readonly traceId: string;
  readonly commandId?: string;
}

const traces = new AsyncLocalStorage<TraceContext>();

export function currentTrace(): TraceContext | undefined {
  return traces.getStore();
}

export function withTrace<T>(context: TraceContext, work: () => T): T {
  return traces.run(context, work);
}

export function freshTraceId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}
