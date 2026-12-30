import type { SimTimeMs } from "@clockgrove/contracts";
import { deriveEnvironmentState, type EnvironmentPolicy } from "@clockgrove/domain";
import type { ContinuousState } from "../../scheduler/catch-up.js";

export const MAX_TIME = (1n << 63n) - 1n;
export function numberOf(state: ContinuousState, key: string): number {
  const value = state[key];
  if (typeof value !== "number") throw new TypeError("wellbeing state quantity must be a number");
  return value;
}

export function bigOf(state: ContinuousState, key: string): bigint {
  const value = state[key];
  if (typeof value !== "bigint") throw new TypeError("wellbeing state quantity must be a bigint");
  return value;
}

export function clamp(value: bigint): bigint {
  return value < 0n ? 0n : value > 10000n ? 10000n : value;
}

/** Health follows wetness's rule: floor division, nonnegative remainder, clamped to 0..10000. */
export function integrateHealth(
  health: number,
  remainder: bigint,
  elapsed: bigint,
  signedPerInterval: bigint,
  interval: bigint,
): { health: number; healthRemainder: bigint } {
  const units = remainder + elapsed * signedPerInterval;
  const delta = units >= 0n ? units / interval : -((-units + interval - 1n) / interval);
  const raw = BigInt(health) + delta;
  return {
    health: Number(clamp(raw)),
    healthRemainder: raw < 0n || raw >= 10000n ? 0n : units - delta * interval,
  };
}

/** First time in `(at, limit]` where `holds` is true, given it is false at `at` and monotone. */
export function first(
  at: bigint,
  holds: (time: bigint) => boolean,
  limit: bigint,
): bigint | undefined {
  if (limit <= at || !holds(limit)) return undefined;
  let low: bigint = at;
  let high: bigint = limit;
  while (high - low > 1n) {
    const middle = low + (high - low) / 2n;
    if (holds(middle)) high = middle;
    else low = middle;
  }
  return high;
}

/** Rain in force from `at`: the held override until its boundary, then the authored segment. */
export function settle(
  environment: EnvironmentPolicy | undefined,
  state: ContinuousState,
  at: SimTimeMs,
): { rain: number; until: SimTimeMs } {
  if (!environment?.weatherSegments)
    return { rain: numberOf(state, "rain"), until: (MAX_TIME + 1n) as SimTimeMs };
  const until = bigOf(state, "rainUntil") as SimTimeMs;
  if (at < until) return { rain: numberOf(state, "rain"), until };
  const derived = deriveEnvironmentState(environment, at);
  return {
    rain: environment.weatherSegments[derived.segmentIndex]!.rainIntensity ?? 0,
    until: derived.nextWeatherBoundary,
  };
}
