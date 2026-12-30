import type { SimTimeMs } from "@clockgrove/contracts";
import {
  discomfortThreshold,
  type EnvironmentPolicy,
  type PhysicalNeeds,
  type PlayerNeeds,
  type WellbeingPolicy,
  wetThreshold,
} from "@clockgrove/domain";
import type { ContinuousState } from "../../scheduler/catch-up.js";
import { bigOf, clamp, first, integrateHealth, numberOf, settle } from "./arithmetic.js";

/** The need values one actor's wellbeing system integrates together. */
export interface PlayerWellbeingSnapshot {
  readonly hunger: number;
  readonly hungerRemainder: bigint;
  readonly wetness: number;
  readonly wetnessRemainder: bigint;
  readonly thirst: number;
  readonly thirstRemainder: bigint;
  readonly health: number;
  readonly healthRemainder: bigint;
}

export interface PlayerWellbeingSystemInit extends PlayerWellbeingSnapshot {
  readonly protection: number;
  /** Rain intensity in force from the state's time until `rainUntil`, then the authored segment. */
  readonly rain: number;
  readonly rainUntil: SimTimeMs;
}

export function playerWellbeingSystemState(init: PlayerWellbeingSystemInit): ContinuousState {
  return Object.freeze({
    health: init.health,
    healthRemainder: init.healthRemainder,
    hunger: init.hunger,
    hungerRemainder: init.hungerRemainder,
    protection: init.protection,
    rain: init.rain,
    rainUntil: init.rainUntil,
    thirst: init.thirst,
    thirstRemainder: init.thirstRemainder,
    wetness: init.wetness,
    wetnessRemainder: init.wetnessRemainder,
  });
}

export function playerWellbeingSnapshotOf(state: ContinuousState): PlayerWellbeingSnapshot {
  return Object.freeze({
    hunger: numberOf(state, "hunger"),
    hungerRemainder: bigOf(state, "hungerRemainder"),
    wetness: numberOf(state, "wetness"),
    wetnessRemainder: bigOf(state, "wetnessRemainder"),
    thirst: numberOf(state, "thirst"),
    thirstRemainder: bigOf(state, "thirstRemainder"),
    health: numberOf(state, "health"),
    healthRemainder: bigOf(state, "healthRemainder"),
  });
}

/** Thirst rises like hunger: floor with remainder, clamped to 10000. */
export function integrateThirst(
  thirst: number,
  remainder: bigint,
  elapsed: bigint,
  perInterval: number,
  interval: bigint,
): { thirst: number; thirstRemainder: bigint } {
  const units = remainder + elapsed * BigInt(perInterval);
  const raw = BigInt(thirst) + units / interval;
  return { thirst: Number(clamp(raw)), thirstRemainder: raw >= 10000n ? 0n : units % interval };
}

export interface PlayerWellbeingSystemConfig {
  readonly objectId: string;
  readonly environment: EnvironmentPolicy;
  readonly wellbeing: WellbeingPolicy;
  readonly decisionIntervalMs: bigint;
  readonly integrate: (
    needs: PhysicalNeeds,
    protection: number,
    rain: number,
    to: SimTimeMs,
  ) => PhysicalNeeds;
}

function needsAt(state: ContinuousState, at: SimTimeMs): PhysicalNeeds {
  return Object.freeze({
    hunger: numberOf(state, "hunger"),
    wetness: numberOf(state, "wetness"),
    integratedAt: at,
    hungerRemainder: bigOf(state, "hungerRemainder"),
    wetnessRemainder: bigOf(state, "wetnessRemainder"),
  });
}

/** A long advance may leave critical health again before the next observation. */
export function integrateWellbeingWithCrossings(
  config: PlayerWellbeingSystemConfig,
  state: ContinuousState,
  from: SimTimeMs,
  to: SimTimeMs,
  previous: NonNullable<PlayerNeeds["thresholds"]>,
  fatalAt?: bigint,
) {
  const { environment, wellbeing, decisionIntervalMs: interval, integrate } = config;

  const urgentHunger = wellbeing.urgentHunger ?? 10001;
  const urgentThirst = wellbeing.urgentThirst ?? 10001;
  const thirstPerInterval = wellbeing.thirstPerInterval ?? 0;
  interface View {
    readonly state: ContinuousState;
    readonly at: SimTimeMs;
    readonly rain: number;
    readonly protection: number;
    readonly needs: PhysicalNeeds;
  }

  const hungerAt = (view: View, time: bigint): number =>
    integrate(view.needs, view.protection, view.rain, time as SimTimeMs).hunger;
  const wetnessAt = (view: View, time: bigint): number =>
    integrate(view.needs, view.protection, view.rain, time as SimTimeMs).wetness;
  const thirstAt = (view: View, time: bigint): number =>
    integrateThirst(
      numberOf(view.state, "thirst"),
      bigOf(view.state, "thirstRemainder"),
      time - view.at,
      thirstPerInterval,
      interval,
    ).thirst;
  const hungryAt = (view: View, time: bigint): boolean => hungerAt(view, time) >= urgentHunger;
  const thirstyAt = (view: View, time: bigint): boolean => thirstAt(view, time) >= urgentThirst;
  const wetAt = (view: View, time: bigint): boolean =>
    wetnessAt(view, time) >= discomfortThreshold(environment);
  const comfortableAt = (view: View, time: bigint): boolean =>
    !hungryAt(view, time) && !thirstyAt(view, time) && !wetAt(view, time);
  const healthAt = (view: View, time: bigint, comfortable: boolean): number =>
    integrateHealth(
      numberOf(view.state, "health"),
      bigOf(view.state, "healthRemainder"),
      time - view.at,
      BigInt(comfortable ? wellbeing.healthRecoveryPerInterval : -wellbeing.healthLossPerInterval),
      interval,
    ).health;

  function viewOf(state: ContinuousState, at: SimTimeMs, rain: number): View {
    return {
      state,
      at,
      rain,
      protection: numberOf(state, "protection"),
      needs: needsAt(state, at),
    };
  }

  /** The first millisecond in `(at, limit]` at which the derived comfort differs, if any. */
  function comfortChange(view: View, limit: bigint): bigint | undefined {
    const at = view.at;
    const hungry = hungryAt(view, at);
    const thirsty = thirstyAt(view, at);
    const wet = wetAt(view, at);
    if (!hungry && !thirsty && !wet) {
      const times = [
        first(view.at, (time) => hungryAt(view, time), limit),
        first(view.at, (time) => thirstyAt(view, time), limit),
        first(view.at, (time) => wetAt(view, time), limit),
      ].filter((time): time is bigint => time !== undefined);
      return times.length === 0 ? undefined : times.reduce((a, b) => (b < a ? b : a));
    }
    if (!hungry && !thirsty && wet) {
      const off = first(view.at, (time) => !wetAt(view, time), limit);
      if (off === undefined) return undefined;
      // Hunger and thirst never fall, so they must still be below urgent where wetness lets go.
      return comfortableAt(view, off) ? off : undefined;
    }
    return undefined;
  }

  const thresholds = { ...previous };
  let firstCritical: { at: bigint; signs: NonNullable<PlayerNeeds["illnessSigns"]> } | undefined;
  let current = state;
  let at = from;
  while (at < to) {
    const { rain, until } = settle(environment, current, at);
    // Split at the danger deadline so longer advances retain the exact crossing time.
    const weatherEnd = to < until ? to : until;
    const pieceEnd =
      fatalAt !== undefined && at < fatalAt && fatalAt < weatherEnd ? fatalAt : weatherEnd;
    const view = viewOf(current, at, rain);
    const change = comfortChange(view, pieceEnd);
    const end = (change !== undefined && change < pieceEnd ? change : pieceEnd) as SimTimeMs;
    const next = integrate(view.needs, view.protection, rain, end);
    const elapsed = end - at;
    const thirst = integrateThirst(
      numberOf(current, "thirst"),
      bigOf(current, "thirstRemainder"),
      elapsed,
      thirstPerInterval,
      interval,
    );
    const fatal = fatalAt !== undefined && end >= fatalAt;
    const health = fatal
      ? { health: 0, healthRemainder: 0n }
      : integrateHealth(
          numberOf(current, "health"),
          bigOf(current, "healthRemainder"),
          elapsed,
          BigInt(
            comfortableAt(view, at)
              ? wellbeing.healthRecoveryPerInterval
              : -wellbeing.healthLossPerInterval,
          ),
          interval,
        );
    // Within this weather and comfort segment each value moves in one direction.
    // Search only lines actually crossed, even if another need already caused discomfort.
    const track = (
      key: keyof typeof thresholds,
      before: number,
      after: number,
      line: number,
      valueAt: (t: bigint) => number,
      below = false,
    ) => {
      const crossed =
        after < line ? (value: number) => value < line : (value: number) => value >= line;
      if (crossed(before)) return;
      const time = first(view.at, (t) => crossed(valueAt(t)), end)!;
      if (key === "critical" && after < line && !firstCritical) {
        // Read the interval that caused the loss, before simultaneous changes or relief.
        const prior = time - 1n;
        const signs: ("hungry" | "thirsty" | "wet")[] = [];
        if (time !== fatalAt) {
          if (hungryAt(view, prior)) signs.push("hungry");
          if (thirstyAt(view, prior)) signs.push("thirsty");
          if (wetAt(view, prior)) signs.push("wet");
        }
        firstCritical = { at: time, signs };
      }
      thresholds[key] = { entered: below ? after < line : after >= line, at: time };
    };
    track("hungry", view.needs.hunger, next.hunger, urgentHunger, (t) => hungerAt(view, t));
    track("thirsty", numberOf(current, "thirst"), thirst.thirst, urgentThirst, (t) =>
      thirstAt(view, t),
    );
    track("wet", view.needs.wetness, next.wetness, wetThreshold(environment), (t) =>
      wetnessAt(view, t),
    );
    track(
      "uncomfortable",
      view.needs.wetness,
      next.wetness,
      discomfortThreshold(environment),
      (t) => wetnessAt(view, t),
    );
    const atHealth = (t: bigint) =>
      fatalAt !== undefined && t >= fatalAt ? 0 : healthAt(view, t, comfortableAt(view, at));
    track(
      "critical",
      numberOf(current, "health"),
      health.health,
      wellbeing.criticalHealth,
      atHealth,
      true,
    );
    track("fatal", numberOf(current, "health"), health.health, 1, atHealth, true);
    current = playerWellbeingSystemState({
      ...next,
      ...thirst,
      ...health,
      protection: view.protection,
      rain,
      rainUntil: until,
    });
    at = end;
  }
  const { rain, until } = settle(environment, current, at);
  return {
    enteredCritical: firstCritical !== undefined,
    firstCritical,
    thresholds,
    state: playerWellbeingSystemState({
      ...playerWellbeingSnapshotOf(current),
      protection: numberOf(current, "protection"),
      rain,
      rainUntil: until,
    }),
  };
}
