import { w3cTraceparent } from "@clockgrove/contracts/client";

export interface TraceOptions {
  readonly traceparent?: string;
}

type WithTraceId<T> = T extends object ? T & { readonly traceId?: string } : T;

/** withTrace also exposes the engine's ID for results like true or "denied". */
export interface Traced<T> extends Promise<WithTraceId<T>> {
  withTrace(): Promise<{ readonly value: T; readonly traceId: string | undefined }>;
}

export function responseTraceId(response: Response): string | undefined {
  try {
    const header = response.headers.get("traceresponse");
    if (!header) return undefined;
    return w3cTraceparent(header, "traceresponse").slice(3, 35);
  } catch {
    return undefined;
  }
}

/** One context across nested calls, including retries of the same turn. */
export class CallTrace implements TraceOptions {
  readonly traceparent: string;
  traceId: string | undefined;

  constructor(options?: TraceOptions) {
    this.traceparent =
      options?.traceparent ??
      `00-${crypto.randomUUID().replaceAll("-", "")}-${crypto.randomUUID().replaceAll("-", "").slice(-16)}-00`;
  }

  async send(input: Parameters<typeof fetch>[0], init?: RequestInit, fetcher = globalThis.fetch) {
    const response = await fetcher(input, {
      ...init,
      headers: { ...init?.headers, traceparent: this.traceparent },
    });
    this.traceId = responseTraceId(response);
    return response;
  }
}

export function traceCall<T>(
  options: TraceOptions | undefined,
  work: (trace: CallTrace) => Promise<T>,
): Traced<T> {
  const trace = options instanceof CallTrace ? options : new CallTrace(options);
  const result = work(trace).then((value) => {
    // Keep the wire payload intact for clients that serialize or forward it.
    if (
      trace.traceId &&
      value &&
      typeof value === "object" &&
      !("traceId" in value) &&
      Object.isExtensible(value)
    )
      Object.defineProperty(value, "traceId", { value: trace.traceId });
    return value as WithTraceId<T>;
  });
  return Object.assign(result, {
    withTrace: async () => ({ value: (await result) as T, traceId: trace.traceId }),
  });
}

export function traced<T>(
  options: TraceOptions | undefined,
  work: (send: typeof fetch) => Promise<T>,
  fetcher?: typeof fetch,
): Traced<T> {
  return traceCall(options, (trace) => work((input, init) => trace.send(input, init, fetcher)));
}
