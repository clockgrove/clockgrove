import { AsyncLocalStorage } from "node:async_hooks";
import { currentTrace, freshTraceId, withTrace } from "@clockgrove/persistence";

function totals() {
  return { roundTrips: 0, statements: 0, connections: 0, longestRun: 0 };
}

type Totals = ReturnType<typeof totals>;
const active = new AsyncLocalStorage<Work | undefined>();

class Work {
  readonly local = totals();
  readonly inclusive = totals();
  readonly clients = new WeakSet<object>();
  readonly frequencies = new Map<string, number>();
  mostRepeated = 0;
  tool?: string;
  pending = 1;
  constructor(
    readonly name: string,
    public traceId: string,
  ) {}

  release() {
    if (--this.pending) return;
    console.log(
      JSON.stringify({
        event: "database_work",
        name: this.tool ?? this.name,
        traceId: this.traceId,
        ...this.local,
        mostRepeated: this.mostRepeated,
        ...(this.tool && { longestRunWithOwners: this.inclusive.longestRun }),
      }),
    );
    this.frequencies.clear();
  }

  owner() {
    const start = this.inclusive.longestRun;
    return (counts: Totals) => {
      const all = this.inclusive;
      all.roundTrips += counts.roundTrips;
      all.connections += counts.connections;
      all.statements += counts.statements;
      all.longestRun = Math.max(all.longestRun, start + counts.longestRun);
    };
  }
}

export const databaseWork = () => active.getStore();

/** Finished work owns no new send: a look can use the activation a settled entry left behind. */
export function captureDatabaseWork() {
  const work = databaseWork();
  return <T>(run: () => T) => active.run(work?.pending ? work : databaseWork(), run);
}

export function retainWork<T>(promise: Promise<T>) {
  const work = databaseWork();
  if (work?.pending) {
    work.pending++;
    const release = () => work.release();
    void promise.then(release, release);
  }
  return promise;
}

let strict = false;

/** Test-only Worker entries that do not use the local Wrangler build. */
export function requireDatabaseWork() {
  strict = true;
}
declare const CLOCKGROVE_TEST_WORKER: boolean;

export function checkDatabaseWork() {
  if (
    (strict || (typeof CLOCKGROVE_TEST_WORKER !== "undefined" && CLOCKGROVE_TEST_WORKER)) &&
    !databaseWork()?.pending
  )
    throw new Error("PostgreSQL send outside counted Worker work");
}

// A flight extends only paths already completed at send time, even across connections.
export function databaseFlight(client: object, statements: string[]) {
  const work = databaseWork();
  if (!work?.pending) return;
  const { local, inclusive, frequencies, clients } = work;
  const opening = !clients.has(client);
  clients.add(client);
  for (const text of statements) {
    const count = (frequencies.get(text) ?? 0) + 1;
    frequencies.set(text, count);
    work.mostRepeated = Math.max(work.mostRepeated, count);
  }
  const localDepth = local.longestRun + 1;
  const inclusiveDepth = inclusive.longestRun + 1;
  for (const counts of [local, inclusive]) {
    counts.roundTrips++;
    counts.statements += statements.length;
    if (opening) counts.connections++;
  }
  return () => {
    local.longestRun = Math.max(local.longestRun, localDepth);
    inclusive.longestRun = Math.max(inclusive.longestRun, inclusiveDepth);
  };
}

function streamingBody(value: unknown) {
  // Preserve workerd's implicit length for buffered bodies and downloads.
  if (value instanceof Response && value.body && value.status !== 101) {
    const type = value.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (type === "text/event-stream" || type === "application/x-ndjson") return value.body;
  }
  return value instanceof ReadableStream ? value : undefined;
}

function replaceBody(value: unknown, body: ReadableStream) {
  return value instanceof Response ? new Response(body, value) : body;
}

// RPC snapshots the reply before the consumer pulls. Send the final totals
// separately so neither application bytes nor their backpressure carry metadata.
function streamCounts(done: Promise<void>, work: Work) {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      await done.catch(() => {});
      controller.enqueue(new TextEncoder().encode(JSON.stringify(work.inclusive)));
      controller.close();
    },
  });
}

function receiveStream(value: unknown, counts: ReadableStream, include: (counts: Totals) => void) {
  const stream = streamingBody(value)!;
  const final = retainWork(
    new Response(counts)
      .json()
      .then((counts) => include(counts as Totals))
      .catch(() => {}),
  );
  const pipe = new TransformStream();
  // Make the completed depth visible before the consumer resumes from EOF.
  void stream
    .pipeTo(pipe.writable, { preventClose: true, preventAbort: true })
    .then(
      async () => {
        await final;
        await pipe.writable.close();
      },
      async (error) => {
        await final;
        await pipe.writable.abort(error);
      },
    )
    .catch(() => {});
  return replaceBody(value, pipe.readable);
}

function execute(
  name: string,
  traceId: string,
  run: () => unknown,
  rpc: boolean | "fetch" = false,
) {
  const work = new Work(name, traceId);
  return active.run(work, () => {
    const finish = (result: unknown) => {
      const body = streamingBody(result);
      if (body) {
        const pipe = new TransformStream();
        const done = retainWork(body.pipeTo(pipe.writable));
        const value = replaceBody(result, pipe.readable);
        if (rpc === true) return { value, finalCounts: streamCounts(done, work) };
        return rpc ? { value, databaseCounts: work.inclusive } : value;
      }
      const value = result;
      return rpc ? { value, databaseCounts: work.inclusive } : value;
    };
    const fail = (error: unknown) => {
      if (rpc !== true) throw error;
      return { databaseError: error, databaseCounts: work.inclusive };
    };
    let asyncResult = false;
    try {
      const result = run();
      if (result instanceof Promise) {
        asyncResult = true;
        return result.then(finish, fail).finally(() => work.release());
      }
      return finish(result);
    } catch (error) {
      return fail(error);
    } finally {
      // Synchronous helpers invoked from constructors must retain their return type.
      if (!asyncResult) work.release();
    }
  });
}

// The SDK polls and rechecks deliveries from timers after manageWebhook has returned.
export function webhookRead(read: () => Promise<Response>) {
  if (databaseWork()?.pending) return retainWork(withTrace({ traceId: freshTraceId() }, read));
  const traceId = freshTraceId();
  return execute("McpOperatorDO.webhookRead", traceId, () =>
    withTrace({ traceId }, read),
  ) as Promise<Response>;
}

export function presenceTimer(refresh: () => void) {
  const traceId = freshTraceId();
  execute("SpaceDO.presenceTimer", traceId, () => withTrace({ traceId }, refresh));
}

const traceHeader = "x-clockgrove-work-trace";
const countsHeader = "x-clockgrove-work-counts";
const validTrace = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{32}$/u.test(value);

function copyResponse(response: Response) {
  const init =
    response.status === 101 && "webSocket" in response
      ? { status: 101, headers: response.headers, webSocket: response.webSocket }
      : response;
  return new Response(response.body, init);
}

/** Keep transport metadata outside application arguments and results. */
export function countedStub<T>(stub: T): T {
  if (!stub || typeof stub !== "object") return stub;
  return new Proxy(stub, {
    get(target, key) {
      const call = Reflect.get(target, key);
      if (typeof key !== "string" || typeof call !== "function" || key === "then") return call;
      return async (...args: unknown[]) => {
        const work = databaseWork();
        if (!work) return Reflect.apply(call, target, args);
        const include = work.owner();
        if (key === "fetch") {
          const request = new Request(args[0] as Request, args[1] as RequestInit);
          request.headers.set(traceHeader, work.traceId);
          const response: Response = await Reflect.apply(call, target, [request]);
          const counts = response.headers.get(countsHeader);
          if (!counts) return response;
          include(JSON.parse(counts));
          const clean = copyResponse(response);
          clean.headers.delete(countsHeader);
          return clean;
        }
        const reply = await Reflect.apply(call, target, [...args, { databaseTrace: work.traceId }]);
        if (reply?.finalCounts) return receiveStream(reply.value, reply.finalCounts, include);
        if (!reply?.databaseCounts) return reply;
        include(reply.databaseCounts);
        if ("databaseError" in reply) throw reply.databaseError;
        return reply.value;
      };
    },
  });
}

function workflowStep(step: object, name: string, trace: string) {
  return new Proxy(step, {
    get(target, key) {
      const method = Reflect.get(target, key);
      if (typeof method !== "function") return method;
      // A Workflow step is an RPC stub. Reading .bind or .call dispatches a remote method.
      if (key !== "do") return (...args: unknown[]) => Reflect.apply(method, target, args);
      return (...args: unknown[]) => {
        // Step names are authored phases and loop indexes. Payloads never enter the line.
        const stepName = name + "." + args[0];
        const index = typeof args[1] === "function" ? 1 : 2;
        const callback = args[index] as (...args: unknown[]) => unknown;
        args[index] = (...input: unknown[]) =>
          // An override can delegate to super.run with the same step.
          databaseWork()
            ? callback(...input)
            : execute(stepName, currentTrace()?.traceId ?? trace, () => callback(...input));
        return Reflect.apply(method, target, args);
      };
    },
  });
}

const wrapped = new WeakSet<object>();
function instrument(
  target: object,
  name: string,
  bases: object[],
  workflow = false,
  framework?: object,
) {
  if (wrapped.has(target)) return;
  wrapped.add(target);
  const seen = new Set<string>(["constructor"]);
  for (
    let proto = target;
    proto && proto !== Object.prototype && !bases.includes(proto);
    proto = Object.getPrototypeOf(proto)
  ) {
    // The Agents SDK detects application overrides by own-property checks.
    // Only its platform handlers are entries. Leave its lifecycle hooks inherited.
    const keys =
      proto === framework
        ? ["alarm", "fetch", "webSocketMessage", "webSocketClose", "webSocketError"]
        : Object.getOwnPropertyNames(proto);
    for (const key of keys) {
      if (seen.has(key) || (workflow && key !== "run")) continue;
      seen.add(key);
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      const method = descriptor?.value;
      if (typeof method !== "function" || wrapped.has(method)) continue;
      const entry = function (this: unknown, ...args: unknown[]) {
        const run = () => method.apply(this, args);
        if (databaseWork()) return run();
        const request = key === "fetch" && args[0] instanceof Request ? args[0] : undefined;
        const header = name && request?.headers.get(traceHeader);
        const tag =
          name && !request && !workflow
            ? (args.at(-1) as { databaseTrace?: unknown } | undefined)
            : undefined;
        const rpc = validTrace(tag?.databaseTrace);
        if (rpc) args.pop();
        if (request && validTrace(header)) {
          const clean = new Request(request);
          clean.headers.delete(traceHeader);
          args[0] = clean;
        }
        const trace = rpc
          ? String(tag?.databaseTrace)
          : validTrace(header)
            ? header
            : freshTraceId();
        if (workflow && key === "run" && args[1]) {
          args[1] = workflowStep(args[1] as object, name, trace);
          return run();
        }
        const result = execute(
          name ? name + "." + key : key,
          trace,
          name ? () => withTrace({ traceId: trace }, run) : run,
          rpc || (validTrace(header) && "fetch"),
        );
        if (!validTrace(header)) return result;
        return Promise.resolve(result).then((reply) => {
          const { value, databaseCounts } = reply as { value: Response; databaseCounts: Totals };
          const response = copyResponse(value);
          response.headers.set(countsHeader, JSON.stringify(databaseCounts));
          return response;
        });
      };
      wrapped.add(entry);
      Object.defineProperty(target, key, { ...descriptor, value: entry });
    }
  }
}

/** Discover the actual export names even in bundles built without keep_names. */
export function countEntries(
  exports: Record<string, unknown>,
  bases: object[],
  workflow: object,
  framework: object,
) {
  for (const [name, value] of Object.entries(exports)) {
    if (name === "default" && value && typeof value === "object") instrument(value, "", []);
    if (typeof value !== "function" || !value.prototype) continue;
    if (bases.some((base) => base.isPrototypeOf(value.prototype)))
      instrument(value.prototype, name, bases, workflow.isPrototypeOf(value.prototype), framework);
  }
}
