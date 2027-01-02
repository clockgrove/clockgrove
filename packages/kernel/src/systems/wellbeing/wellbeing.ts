import type { SimTimeMs } from "@clockgrove/contracts";
import {
  deriveComfort,
  type EnvironmentPolicy,
  type ResidentNeed,
  type WellbeingPolicy,
  type WorldNeeds,
} from "@clockgrove/domain";
import type {
  ContinuousState,
  ContinuousSystem,
  ContinuousThreshold,
} from "../../scheduler/catch-up.js";
import {
  EXPOSURE_HORIZON,
  type NeedsIntegrator,
  reuseLastIntegration,
} from "../environment/systems.js";
import { bigOf, first, integrateHealth, MAX_TIME, numberOf, settle } from "./arithmetic.js";

export const WELLBEING_SYSTEM_KIND_PREFIX = "wellbeing:";
export const WELLBEING_SYSTEM_VERSION = 1;

/** Labels a wellbeing system reports; several at one time are joined with `+`. */
export const WELLBEING_NEED = "need.";
export const WELLBEING_UNCOMFORTABLE = "comfort.uncomfortable";
export const WELLBEING_COMFORTABLE = "comfort.comfortable";
export const WELLBEING_HEALTH_ENTERED = "health.entered";
export const WELLBEING_HEALTH_LEFT = "health.left";
export const WELLBEING_DEATH = "health.death";

export function wellbeingSystemKind(objectId: string): string {
  return `${WELLBEING_SYSTEM_KIND_PREFIX}${objectId}`;
}

export interface WellbeingSystemConfig {
  readonly objectId: string;
  readonly environment: EnvironmentPolicy | undefined;
  readonly meters: readonly ResidentNeed[];
  readonly wellbeing: WellbeingPolicy;
  readonly decisionIntervalMs: bigint;
  /** The world's single meter arithmetic (`integrateNeedsWith`); never re-stated here. */
  readonly integrate: NeedsIntegrator;
  /** Lifecycle (RW-0109): reports `health.death` at the first millisecond health is at or below it. */
  readonly deathHealth?: number;
}

export interface WellbeingSnapshot {
  readonly health: number;
  readonly healthRemainder: bigint;
}

export interface WellbeingSystemInit extends WellbeingSnapshot {
  readonly meters: readonly ResidentNeed[];
  readonly protection: number;
  readonly rain: number;
  readonly rainUntil: SimTimeMs;
}

export function wellbeingSystemState(init: WellbeingSystemInit): ContinuousState {
  const state: Record<string, bigint | number> = {
    health: init.health,
    healthRemainder: init.healthRemainder,
    protection: init.protection,
    rain: init.rain,
    rainUntil: init.rainUntil,
  };
  // The scheduler accepts only numeric quantities. Meter definitions stay in the system config.
  for (const [index, meter] of init.meters.entries()) {
    state[`value${index}`] = meter.value;
    state[`remainder${index}`] = meter.remainder;
  }
  return Object.freeze(state);
}

export function wellbeingSnapshotOf(state: ContinuousState): WellbeingSnapshot {
  return Object.freeze({
    health: numberOf(state, "health"),
    healthRemainder: bigOf(state, "healthRemainder"),
  });
}

function urgent(meter: ResidentNeed): boolean {
  return meter.urgent !== undefined && meter.value >= meter.urgent;
}

function harmful(meter: ResidentNeed): boolean {
  return meter.harm !== undefined && meter.value >= meter.harm;
}

export function createWellbeingSystem(config: WellbeingSystemConfig): ContinuousSystem {
  const { environment, wellbeing, decisionIntervalMs, deathHealth } = config;

  const integrateNeeds = reuseLastIntegration(config.integrate);

  function segment(state: ContinuousState, at: SimTimeMs, target: bigint) {
    const { rain, until } = settle(environment, state, at);
    const limit = target < until ? target : until;
    const protection = numberOf(state, "protection");
    const needs: WorldNeeds = {
      integratedAt: at,
      meters: config.meters.map((meter, index) => ({
        ...meter,
        value: numberOf(state, `value${index}`),
        remainder: bigOf(state, `remainder${index}`),
      })),
    };
    const needsAt = (time: bigint) => integrateNeeds(needs, protection, rain, time as SimTimeMs);
    // Each meter is monotone in constant weather, even when some rise and others fall.
    // Stop at the first individual change, including harm hidden by an already urgent need.
    const change = first(
      at,
      (time) =>
        needsAt(time).meters.some((meter, index) => {
          const before = needs.meters[index]!;
          return urgent(before) !== urgent(meter) || harmful(before) !== harmful(meter);
        }),
      limit,
    );
    const end = (change ?? limit) as SimTimeMs;
    const { health, healthRemainder } = wellbeingSnapshotOf(state);
    const rate = BigInt(
      needs.meters.some(harmful)
        ? -wellbeing.healthLossPerInterval
        : wellbeing.healthRecoveryPerInterval,
    );
    const healthAt = (time: bigint) =>
      integrateHealth(health, healthRemainder, time - at, rate, decisionIntervalMs);
    const next = needsAt(end);
    const nextState = wellbeingSystemState({
      ...healthAt(end),
      meters: next.meters,
      protection,
      rain,
      rainUntil: until,
    });
    return { end, until, needs, next, nextState, health, healthAt };
  }

  function nextThreshold(state: ContinuousState, at: SimTimeMs): ContinuousThreshold | null {
    while (at < MAX_TIME) {
      const { end, until, needs, next, nextState, health, healthAt } = segment(state, at, MAX_TIME);
      const critical = health < wellbeing.criticalHealth;
      const healthChange = first(
        at,
        (time) => {
          const value = healthAt(time).health;
          return (
            value < wellbeing.criticalHealth !== critical ||
            (deathHealth !== undefined && health > deathHealth && value <= deathHealth)
          );
        },
        end,
      );
      const labels: string[] = [];
      if (healthChange === undefined || healthChange === end) {
        for (const [index, meter] of next.meters.entries()) {
          if (urgent(meter) && !urgent(needs.meters[index]!)) labels.push(WELLBEING_NEED + index);
        }
        const { comfort } = deriveComfort(next);
        if (comfort !== deriveComfort(needs).comfort)
          labels.push(comfort === "comfortable" ? WELLBEING_COMFORTABLE : WELLBEING_UNCOMFORTABLE);
      }
      if (healthChange !== undefined) {
        const value = healthAt(healthChange).health;
        if (value < wellbeing.criticalHealth !== critical)
          labels.push(critical ? WELLBEING_HEALTH_LEFT : WELLBEING_HEALTH_ENTERED);
        if (deathHealth !== undefined && health > deathHealth && value <= deathHealth)
          labels.push(WELLBEING_DEATH);
      }
      if (labels.length > 0)
        return { name: labels.join("+"), time: (healthChange ?? end) as SimTimeMs };
      if (end === until) return { name: EXPOSURE_HORIZON, time: end };
      at = end;
      state = nextState;
    }
    return null;
  }

  function integrate(state: ContinuousState, from: SimTimeMs, to: SimTimeMs): ContinuousState {
    while (from < to) {
      const { end, nextState } = segment(state, from, to);
      state = nextState;
      from = end;
    }
    return state;
  }

  return Object.freeze({
    kind: wellbeingSystemKind(config.objectId),
    version: WELLBEING_SYSTEM_VERSION,
    integrate,
    nextThreshold,
  });
}
