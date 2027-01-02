/**
 * The runtime's one wall clock (issue 625). Every read of the current wall-clock time in
 * `apps/runtime/src` goes through `now()` or `nowDate()`; `pnpm check` (scripts/check-runtime-clock.mjs)
 * refuses a direct `Date.now()` or `new Date()` anywhere else there.
 *
 * In a deployed world the clock is the platform's time and `toPlatform`/`fromPlatform` are the
 * identity. A test harness installs a clock that runs ahead of the platform by an offset it sets and
 * advances; an alarm the runtime arms for its own time is handed to the platform at `toPlatform(at)`,
 * so it fires when the test's clock passes it. Simulation time (the kernel's deterministic clock) is
 * not this clock.
 */
export interface RuntimeClock {
  /** Milliseconds since the epoch, as the runtime sees them. */
  now(): number;
  /** The platform's time for a runtime time, for a Durable Object alarm or schedule. */
  toPlatform(at: number): number;
  /** The runtime's time for a platform time read back from an alarm. */
  fromPlatform(at: number): number;
}

const platformClock: RuntimeClock = {
  now: () => Date.now(),
  toPlatform: (at) => at,
  fromPlatform: (at) => at,
};

let installed: RuntimeClock = platformClock;

/** The current wall-clock time in epoch milliseconds. */
export function now(): number {
  return installed.now();
}

/** The current wall-clock time as a `Date`. */
export function nowDate(): Date {
  return new Date(installed.now());
}

/** The platform's time for the runtime time `at`, for `setAlarm` and the Agents SDK `schedule`. */
export function toPlatform(at: number): number {
  return installed.toPlatform(at);
}

/** The runtime's time for the platform time `at`, as `getAlarm` answers it. */
export function fromPlatform(at: number): number {
  return installed.fromPlatform(at);
}

/** A clock `offsetMs()` ahead of the platform's; the native test owner installs one. */
export function offsetClock(offsetMs: () => number): RuntimeClock {
  return {
    now: () => Date.now() + offsetMs(),
    toPlatform: (at) => at - offsetMs(),
    fromPlatform: (at) => at + offsetMs(),
  };
}

/** Replaces the isolate's clock; only a test harness calls this. `undefined` restores the platform's. */
export function installRuntimeClock(clock: RuntimeClock | undefined): void {
  installed = clock ?? platformClock;
}
