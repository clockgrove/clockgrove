import { AsyncLocalStorage } from "node:async_hooks";
import { currentTrace, withTrace } from "@clockgrove/persistence";
import { now } from "./clock.js";
import { captureDatabaseWork, databaseWork, retainWork } from "./database-work.js";
import { SharedRefusal } from "./guest-tools/accepted.js";
import { type PlayObservation, playKind, playOutcome, toolOutcome } from "./play-observation.js";

function counters() {
  return {
    door: undefined as { connections: number; statements: number } | undefined,
    placeVisits: 0,
    runtimeRequests: 0,
    looks: 0,
    databaseMs: 0,
    placeMs: 0,
    modelMs: 0,
    modelIntervals: [] as [number, number][],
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
export type ModelProgress = (index: number, start: number, end?: number) => Promise<void>;
const progress = new WeakMap<Counters, ModelProgress>();

// A place deadline can win before the actor returns its counters. Keep a live
// copy until the final RPC snapshot replaces it, without awaiting telemetry.
export function actorModelProgress() {
  const call = current.getStore();
  const slots = new Map<number, number>();
  let finished = false;
  return {
    finish() {
      finished = true;
      if (call) for (const slot of slots.values()) call.modelIntervals[slot] = [0, 0];
    },
    async update(index: number, start: number, end = Infinity) {
      if (finished) return;
      if (!call) return;
      const slot = slots.get(index) ?? call.modelIntervals.length;
      slots.set(index, slot);
      call.modelIntervals[slot] = [start, end];
    },
  };
}

const current = new AsyncLocalStorage<
  | (Counters & {
      tool?: string;
      kind?: PlayObservation["kind"];
      outcome?: PlayObservation["outcome"];
      worldId?: string;
    })
  | undefined
>();

/** Queues can invoke a callback from another call, even when this entry is unmeasured. */
export function capturePlayMetrics() {
  const call = current.getStore();
  const restore = captureDatabaseWork();
  return <R>(work: () => R) => restore(() => current.run(call, work));
}

// A drain can serve many callers. Reserve the leading caller's work as
// soon as a pass is queued, and release it when the pass ends or is superseded.
export function queuedPass() {
  const { promise, resolve } = Promise.withResolvers<void>();
  retainWork(promise);
  const restore = capturePlayMetrics();
  const trace = currentTrace();
  return { run: <T>(work: () => T) => restore(() => withTrace(trace, work)), finish: resolve };
}

export function bindPlayMetrics<A extends unknown[], R>(work: (...args: A) => R) {
  const run = capturePlayMetrics();
  return (...args: A) => run(() => work(...args));
}

/** Start before admission so that its database work is included once the SDK call is known. */
export async function withPlayMetrics(
  work: () => Promise<Response>,
  report: (event: PlayObservation) => void,
): Promise<Response> {
  if (current.getStore()) return work();
  const start = now();
  return current.run(counters(), async () => {
    let response: Response | undefined;
    try {
      response = await work();
      return response;
    } finally {
      const call = current.getStore();
      if (call?.tool && call.kind) {
        const endMs = Math.max(start, now());
        const { modelIntervals, kind, worldId, outcome, ...logged } = call;
        // Parallel calls and nested gateway instrumentation can cover the same wait.
        let through = start;
        let modelMs = 0;
        for (const [from, to] of modelIntervals.slice().sort(([a], [b]) => a - b)) {
          modelMs += Math.max(0, Math.min(endMs, to) - Math.max(through, from));
          through = Math.max(through, to);
        }
        console.log(
          JSON.stringify({
            event: "play_call",
            ...logged,
            ...databaseTotals(),
            totalMs: endMs - start,
          }),
        );
        report({
          kind,
          worldId: worldId ?? "unassigned",
          startMs: start,
          endMs,
          modelMs,
          outcome: response
            ? (outcome ?? (response.ok ? "failed" : playOutcome(response.status)))
            : "failed",
        });
      }
    }
  });
}

export function recordDoor() {
  const call = current.getStore();
  if (call) {
    const { connections, statements } = databaseTotals();
    call.door = { connections, statements };
  }
}

export function identifyPlayTool(tool: string, args: Record<string, unknown> = {}): void {
  const call = current.getStore();
  if (call) {
    const work = databaseWork();
    if (work) work.tool = tool;
    call.tool = tool;
    call.kind = playKind(tool, args);
  }
}

export function playWorld(worldId: unknown) {
  const call = current.getStore();
  if (call && typeof worldId === "string") call.worldId = worldId;
}

/** The SDK can refuse invalid arguments before dispatching the registered callback. */
export function playInputRefused() {
  const call = current.getStore();
  if (call?.tool) call.outcome ??= "refused";
}

export function playRefusal(status: number, body: Record<string, unknown>) {
  const call = current.getStore();
  if (call?.tool) call.outcome = playOutcome(status, body);
}

export function playFailed(error: unknown): never {
  if (error instanceof SharedRefusal) {
    playRefusal(typeof error.body.status === "number" ? error.body.status : 400, error.body);
    throw error;
  }
  const call = current.getStore();
  if (call?.tool) call.outcome = "failed";
  throw error;
}

export function playAnswer(result: Parameters<typeof toolOutcome>[0]) {
  const call = current.getStore();
  if (call?.tool) call.outcome = toolOutcome(result);
  return result;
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

function databaseTotals() {
  const { connections = 0, statements = 0, roundTrips = 0 } = databaseWork()?.inclusive ?? {};
  return { connections, statements, roundTrips };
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
    return await Promise.race([retainWork(waits.run(open, work)), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function notifyModel(call: Counters, index: number, start: number, end?: number) {
  try {
    await progress.get(call)?.(index, start, end);
  } catch {
    // The place may have already answered and released its RPC callback.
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
  const index = call.modelIntervals.length;
  if (kind === "modelMs") {
    call.modelCalls++;
    call.modelIntervals.push([start, Infinity]);
    void notifyModel(call, index, start);
  }
  try {
    return await playStep(step, work);
  } finally {
    const end = now();
    call[kind] += end - start;
    if (kind === "modelMs") {
      call.modelIntervals[index] = [start, end];
      void notifyModel(call, index, start, end);
    }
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
  notify?: ModelProgress,
): Promise<T & OwnerMetrics> {
  if (!enabled) return work();
  const metrics = counters();
  if (notify) progress.set(metrics, notify);
  const reply = await current.run(metrics, work);
  // Freeze unfinished waits at the owner deadline. Late completions can
  // still update the live context after the answer has left.
  const end = now();
  const modelIntervals = metrics.modelIntervals.map(([from, to]): [number, number] => [
    from,
    Math.min(to, end),
  ]);
  return { ...reply, playMetrics: { ...metrics, modelIntervals } };
}

export function includeOwnerMetrics({ playMetrics }: OwnerMetrics): void {
  const call = current.getStore();
  if (!call || !playMetrics) return;
  call.placeVisits += playMetrics.placeVisits;
  call.runtimeRequests += playMetrics.runtimeRequests;
  call.looks += playMetrics.looks;
  call.databaseMs += playMetrics.databaseMs;
  call.modelMs += playMetrics.modelMs;
  if (playMetrics.modelIntervals) call.modelIntervals.push(...playMetrics.modelIntervals);
  call.modelCalls += playMetrics.modelCalls;
  call.usageHookMs += playMetrics.usageHookMs;
  call.retryMs += playMetrics.retryMs;
  call.placeReads.push(...playMetrics.placeReads);
  call.placeLoaded ||= playMetrics.placeLoaded;
  call.placeInMemory ??= playMetrics.placeInMemory;
  call.packInMemory ??= playMetrics.packInMemory;
}
