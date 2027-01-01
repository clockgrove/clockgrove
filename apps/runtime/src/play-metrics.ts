import { AsyncLocalStorage } from "node:async_hooks";
import { now } from "./clock.js";

function counters() {
  return {
    door: undefined as { connections: number; statements: number } | undefined,
    placeVisits: 0,
    runtimeRequests: 0,
    looks: 0,
    connections: 0,
    statements: 0,
    roundTrips: 0,
    databaseMs: 0,
    placeMs: 0,
    modelMs: 0,
    modelCalls: 0,
    usageHookMs: 0,
    retryMs: 0,
    placeLoaded: false,
    placeReads: [] as { name: string; loaded: boolean }[],
    placeInMemory: undefined as boolean | undefined,
    packInMemory: undefined as boolean | undefined,
  };
}

type Counters = ReturnType<typeof counters>;
const current = new AsyncLocalStorage<(Counters & { tool?: string }) | undefined>();

/** Queues can invoke a callback from another call, even when this entry is unmeasured. */
export function capturePlayMetrics() {
  const call = current.getStore();
  return <R>(work: () => R) => current.run(call, work);
}

export function bindPlayMetrics<A extends unknown[], R>(work: (...args: A) => R) {
  const run = capturePlayMetrics();
  return (...args: A) => run(() => work(...args));
}

/** Start before admission so that its database work is included once the SDK call is known. */
export async function withPlayMetrics(work: () => Promise<Response>): Promise<Response> {
  if (current.getStore()) return work();
  const start = now();
  return current.run(counters(), async () => {
    try {
      return await work();
    } finally {
      const call = current.getStore();
      if (call?.tool)
        console.log(JSON.stringify({ event: "play_call", ...call, totalMs: now() - start }));
    }
  });
}

export function recordDoor() {
  const call = current.getStore();
  if (call) call.door = { connections: call.connections, statements: call.statements };
}

export function identifyPlayTool(tool: string): void {
  const call = current.getStore();
  if (call) call.tool = tool;
}

export function countPlay(kind: "placeVisits" | "runtimeRequests" | "looks") {
  const counters = current.getStore();
  if (counters) counters[kind]++;
}
/** Keep the first observation, even when a head miss needs a second read. */
export function lookMemory(hit: { placeInMemory?: boolean; packInMemory?: boolean }) {
  const call = current.getStore();
  if (!call) return;
  call.placeInMemory ??= hit.placeInMemory;
  call.packInMemory ??= hit.packInMemory;
}

export function placeRead(name: string, loaded: boolean): void {
  const call = current.getStore();
  if (!call) return;
  call.placeReads.push({ name, loaded });
  call.placeLoaded ||= loaded;
}
export function placeLoaded(): void {
  placeRead("act", true);
}

// A journal writer can stay open across acts. Count it once for each call that uses it.
const connections = new WeakMap<Counters, WeakSet<object>>();

export function playConnection(client: object): void {
  const call = current.getStore();
  if (!call) return;
  let seen = connections.get(call);
  if (!seen) {
    seen = new WeakSet();
    connections.set(call, seen);
  }
  if (seen.has(client)) return;
  seen.add(client);
  call.connections++;
}

export function playFlight(statements: number) {
  const call = current.getStore();
  if (call) {
    call.roundTrips++;
    call.statements += statements;
  }
}

type WaitKind = "databaseMs" | "modelMs" | "usageHookMs" | "retryMs" | "placeMs";

const waits = new AsyncLocalStorage<Set<{ step: string }>>();

/** Names a step for `unstalled` while `work` waits on it. */
export async function playStep<T>(step: string, work: () => Promise<T>): Promise<T> {
  const open = waits.getStore();
  if (!open) return work();
  const wait = { step };
  open.add(wait);
  try {
    return await work();
  } finally {
    open.delete(wait);
  }
}

/**
 * `work`, or after `ms` the steps it still waits on. Cloudflare shows a call's logs only once the
 * call ends, so a call that waited forever could never say so itself.
 */
export async function unstalled<T>(ms: number, work: () => Promise<T>) {
  const open = new Set<{ step: string }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ readonly stalled: string[] }>((resolve) => {
    timer = setTimeout(() => resolve({ stalled: [...open].map(({ step }) => step) }), ms);
  });
  try {
    return await Promise.race([waits.run(open, work), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function playWait<T>(
  kind: WaitKind,
  work: () => Promise<T>,
  step: string = kind.slice(0, -2),
): Promise<T> {
  const call = current.getStore();
  if (!call) return playStep(step, work);
  const start = now();
  if (kind === "modelMs") call.modelCalls++;
  try {
    return await playStep(step, work);
  } finally {
    call[kind] += now() - start;
  }
}

/** Nested RPCs run inside an owner's counters without the outer MCP tool name. */
export const collectingPlayMetrics = () => current.getStore() !== undefined;

export const measuringPlay = () => current.getStore()?.tool !== undefined;

export type OwnerMetrics = { playMetrics?: Counters };

/** Owner RPCs cross an async context boundary. Return only counters, including on refusals. */
export async function measuredOwner<T extends object>(
  enabled: boolean,
  work: () => Promise<T>,
): Promise<T & OwnerMetrics> {
  if (!enabled) return work();
  const metrics = counters();
  const reply = await current.run(metrics, work);
  return { ...reply, playMetrics: metrics };
}

export function includeOwnerMetrics({ playMetrics }: OwnerMetrics): void {
  const call = current.getStore();
  if (!call || !playMetrics) return;
  call.placeVisits += playMetrics.placeVisits;
  call.runtimeRequests += playMetrics.runtimeRequests;
  call.looks += playMetrics.looks;
  call.connections += playMetrics.connections;
  call.statements += playMetrics.statements;
  call.roundTrips += playMetrics.roundTrips;
  call.databaseMs += playMetrics.databaseMs;
  call.modelMs += playMetrics.modelMs;
  call.modelCalls += playMetrics.modelCalls;
  call.usageHookMs += playMetrics.usageHookMs;
  call.retryMs += playMetrics.retryMs;
  call.placeReads.push(...playMetrics.placeReads);
  call.placeLoaded ||= playMetrics.placeLoaded;
  call.placeInMemory ??= playMetrics.placeInMemory;
  call.packInMemory ??= playMetrics.packInMemory;
}
