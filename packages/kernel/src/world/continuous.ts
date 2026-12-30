import type { SimTimeMs } from "@clockgrove/contracts";
import {
  declaredPlantsAmong,
  type EcologyPolicy,
  type PhysicalNeeds,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldEvent,
  type WorldNeeds,
  type WorldState,
} from "@clockgrove/domain";
import type { ContinuousSystem } from "../scheduler/catch-up.js";
import {
  createGrowthSystem,
  createWaterSystem,
  type EcologyHolderInit,
  type EcologyPlantInit,
  type EcologyRunOptions,
  type EcologyWaterInit,
  growthSnapshotOf,
  growthSystemState,
  waterSnapshotOf,
  waterSystemState,
} from "../systems/ecology/index.js";
import { rainProtectionOf } from "../systems/utility/score.js";
import {
  createWellbeingSystem,
  wellbeingSnapshotOf,
  wellbeingSystemState,
} from "../systems/wellbeing/index.js";
import { clamp, WETNESS_SCALE } from "./limits.js";
import { active, livingActorsOf } from "./things.js";

/** An actor's health integrated through `through`; no events, nothing stored. */
export function wellbeingAt(
  state: WorldState,
  actor: WorldEntity,
  through: SimTimeMs,
  system: ContinuousSystem | undefined,
  entry = state.wellbeing?.entries.find((candidate) => candidate.objectId === actor.objectId),
  protection?: number,
) {
  if (entry === undefined) return undefined;
  const record = state.environment;
  const needs = actor.actor;
  if (system === undefined || needs === undefined)
    throw new RangeError("wellbeing actor is missing its system or needs");
  if (entry.integratedAt >= through)
    return Object.freeze({
      health: entry.health,
      healthRemainder: entry.healthRemainder,
    });
  const next = wellbeingSnapshotOf(
    system.integrate(
      wellbeingSystemState({
        meters: needs.meters,
        health: entry.health,
        healthRemainder: entry.healthRemainder,
        protection: protection ?? rainProtectionOf(state, actor),
        rain: state.weather.rainIntensity,
        rainUntil: record?.nextWeatherBoundary ?? ((1n << 63n) as SimTimeMs),
      }),
      entry.integratedAt,
      through,
    ),
  );
  return Object.freeze({
    health: next.health,
    healthRemainder: next.healthRemainder,
  });
}
/** A plant's growth integrated through `through`; `undefined` when it has nothing to integrate. */
export function plantAt(
  state: WorldState,
  objectId: string,
  through: SimTimeMs,
  system: ContinuousSystem | undefined,
) {
  const entry = state.ecology?.plants.find((candidate) => candidate.objectId === objectId);
  const entity = state.entities.find((candidate) => candidate.objectId === objectId);
  const record = state.environment;
  if (entry === undefined || entity === undefined || record === undefined || system === undefined)
    throw new RangeError("plant is missing from the physical state");
  if (!active(entity) || entry.integratedAt >= through) return undefined;
  return growthSnapshotOf(
    system.integrate(
      growthSystemState({
        growingMs: entry.growingMs,
        wetness: entry.wetness,
        wetnessRemainder: entry.wetnessRemainder,
        protection: rainProtectionOf(state, entity),
        rain: state.weather.rainIntensity,
        rainUntil: record.nextWeatherBoundary,
        active: true,
      }),
      entry.integratedAt,
      through,
    ),
  );
}
/**
 * The continuous values at `through`, derived with the same lazy integration the kernel journals
 * (needs, wellbeing, plant growth). Pure: it reads the state and writes nothing, so it is a view,
 * never canonical state. `only`, when given, limits it to those things: an act on a place settles
 * only the things it moves, and a plant elsewhere is not in its state.
 */
export function worldContinuousAt(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  through: SimTimeMs,
  only?: ReadonlySet<string>,
) {
  const at = through > state.simulationTime ? through : state.simulationTime;
  const environment = policy.environment;
  const wellbeing = policy.wellbeing;
  const integrate = (
    needs: WorldNeeds,
    protection: number,
    rain: number,
    to: SimTimeMs,
  ): WorldNeeds => integrateNeedsWith(needs, protection, rain, to, policy);
  const actors = livingActorsOf(state).filter(
    (actor) => only === undefined || only.has(actor.objectId),
  );
  return Object.freeze({
    simulationTime: at,
    needs: actors.map((actor) =>
      Object.freeze({
        objectId: actor.objectId,
        needs: integrateNeeds(state, actor, at, policy) as WorldNeeds,
      }),
    ),
    wellbeing:
      wellbeing === undefined
        ? []
        : actors.flatMap((actor) => {
            const next = wellbeingAt(
              state,
              actor,
              at,
              createWellbeingSystem({
                objectId: actor.objectId,
                environment,
                meters: actor.actor!.meters,
                wellbeing,
                decisionIntervalMs: policy.decisionIntervalMs,
                integrate,
              }),
            );
            return next === undefined ? [] : [Object.freeze({ objectId: actor.objectId, ...next })];
          }),
    plants:
      environment === undefined || policy.ecology === undefined
        ? []
        : (only === undefined
            ? policy.ecology.plants
            : declaredPlantsAmong(policy.ecology, only)
          ).flatMap((plant) => {
            const next = plantAt(
              state,
              plant.objectId,
              at,
              createGrowthSystem({
                plant,
                environment,
                integrate: (n, p, r, t) => integratePhysical(n, p, r, t, policy),
              }),
            );
            return next === undefined ? [] : [Object.freeze({ objectId: plant.objectId, ...next })];
          }),
  });
}
export function integrateNeeds(
  state: WorldState,
  actor: WorldEntity,
  through: SimTimeMs,
  policy: WorldBehaviorPolicy,
): WorldNeeds | undefined {
  const needs = actor.actor;
  if (needs === undefined) return undefined;
  return integrateNeedsWith(
    needs,
    rainProtectionOf(state, actor),
    state.weather.rainIntensity,
    through,
    policy,
  );
}
/** Every perishable holder's contents, arrival and lifecycle in `state`. */
export function ecologyHolders(state: WorldState, policy: EcologyPolicy): EcologyHolderInit[] {
  const record = state.ecology;
  if (record === undefined) throw new RangeError("ecology policy without a state record");
  const entities = new Map(state.entities.map((entity) => [entity.objectId as string, entity]));
  const arrivals = new Map(record.perishables.map((entry) => [entry.objectId, entry.arrivedAt]));
  const ids = new Set(policy.perishables.map((entry) => entry.objectId));
  return [...ids].map((objectId) => {
    const entity = entities.get(objectId);
    if (entity === undefined) throw new RangeError("ecology object is missing from the state");
    return {
      objectId,
      quantity: entity.resource?.quantity ?? 0,
      arrival: arrivals.get(objectId) ?? null,
      active: active(entity),
    };
  });
}
/** The dynamic state the ecology systems start from: holder contents, arrivals and plant entries. */
export function ecologyRunOptions(
  state: WorldState,
  policy: EcologyPolicy,
  behavior: WorldBehaviorPolicy,
): EcologyRunOptions {
  const record = state.ecology;
  if (record === undefined) throw new RangeError("ecology policy without a state record");
  const plants: EcologyPlantInit[] = record.plants.map((entry) => {
    const entity = state.entities.find((candidate) => candidate.objectId === entry.objectId);
    if (entity === undefined) throw new RangeError("ecology object is missing from the state");
    return { entry, protection: rainProtectionOf(state, entity), active: active(entity) };
  });
  return {
    policy,
    integrate: (n, p, r, t) => integratePhysical(n, p, r, t, behavior),
    holders: ecologyHolders(state, policy),
    plants,
    ...(record.waterHolders === undefined ? {} : { waterHolders: ecologyWaters(state) }),
  };
}
export function ecologyWaters(state: WorldState): EcologyWaterInit[] {
  return (state.ecology?.waterHolders ?? []).map((entry) => {
    const entity = state.entities.find((candidate) => candidate.objectId === entry.objectId)!;
    return {
      entry,
      quantity: entity.resource!.quantity,
      protection: rainProtectionOf(state, entity),
      active: active(entity),
    };
  });
}
export function waterAt(
  state: WorldState,
  objectId: string,
  through: SimTimeMs,
  policy: WorldBehaviorPolicy,
) {
  const init = ecologyWaters(state).find((candidate) => candidate.entry.objectId === objectId);
  const holder = policy.ecology?.waterHolders?.find((candidate) => candidate.objectId === objectId);
  if (
    init === undefined ||
    holder === undefined ||
    policy.environment === undefined ||
    state.environment === undefined
  )
    throw new RangeError("water holder without policy/state");
  if (init.entry.integratedAt >= through) return undefined;
  const system = createWaterSystem(holder, policy.environment);
  const next = waterSnapshotOf(
    system.integrate(
      waterSystemState({
        ...init.entry,
        quantity: init.quantity,
        protection: init.protection,
        active: init.active,
        rain: state.weather.rainIntensity,
        rainUntil: state.environment.nextWeatherBoundary,
      }),
      init.entry.integratedAt,
      through,
    ),
  );
  return {
    objectId: init.entry.objectId,
    collected: Number(next.collected ?? 0n),
    evaporated: Number(next.evaporated ?? 0n),
    collectionRemainder: next.collectionRemainder,
    evaporationRemainder: next.evaporationRemainder,
    integratedAt: through,
  };
}
/**
 * The world's single needs/wetness arithmetic, given the rain intensity and shelter protection in
 * force. `integrateNeeds` and the environment exposure system both call it.
 */
export function integrateNeedsWith(
  needs: WorldNeeds,
  rainProtection: number,
  rainIntensity: number,
  through: SimTimeMs,
  policy: WorldBehaviorPolicy,
): WorldNeeds {
  const elapsed = through - needs.integratedAt;
  if (elapsed < 0n) throw new RangeError("need integration cannot move backwards");
  const exposed = BigInt(rainIntensity) * (10000n - BigInt(rainProtection));
  const meters = needs.meters.map((m) => {
    const scale = m.rain ? WETNESS_SCALE : 1n;
    const rate = m.rain
      ? BigInt(m.perInterval) * exposed - BigInt(m.dryingPerInterval ?? 0) * (scale - exposed)
      : BigInt(m.perInterval);
    const denominator = policy.decisionIntervalMs * scale;
    const units = m.remainder + elapsed * rate;
    const delta = units >= 0n ? units / denominator : -((-units + denominator - 1n) / denominator);
    const raw = BigInt(m.value) + delta;
    return {
      ...m,
      value: Number(clamp(raw)),
      remainder: raw < 0n || raw >= 10000n ? 0n : units - delta * denominator,
    };
  });
  return { integratedAt: through, meters };
}
export function integratePhysical(
  needs: PhysicalNeeds,
  protection: number,
  rain: number,
  through: SimTimeMs,
  policy: WorldBehaviorPolicy,
): PhysicalNeeds {
  const {
    meters: [food, water],
  } = integrateNeedsWith(
    {
      integratedAt: needs.integratedAt,
      meters: [
        {
          name: "hunger",
          value: needs.hunger,
          remainder: needs.hungerRemainder,
          perInterval: policy.hungerPerInterval ?? 0,
        },
        {
          name: "wetness",
          value: needs.wetness,
          remainder: needs.wetnessRemainder,
          perInterval: policy.wetnessPerInterval ?? 0,
          rain: true,
          dryingPerInterval: policy.dryingPerInterval ?? 0,
        },
      ],
    },
    protection,
    rain,
    through,
    policy,
  );
  return {
    integratedAt: through,
    hunger: food!.value,
    hungerRemainder: food!.remainder,
    wetness: water!.value,
    wetnessRemainder: water!.remainder,
  };
}

/** What an actor's needs came to by an act's time, as the world's own events tell it. */
export type SettledEvent = {
  readonly [Type in "needs.changed" | "wellbeing.integrated"]: {
    readonly type: Type;
    readonly payload: Extract<WorldEvent, { type: Type }>["payload"];
  };
}["needs.changed" | "wellbeing.integrated"];

/**
 * What has been done until now to those of `ids` who have needs, by the cover each is under. An act
 * that takes them from it settles this, so time spent there is not counted under what comes next.
 */
export function neededUntilNow(
  state: WorldState,
  behavior: WorldBehaviorPolicy,
  ids: ReadonlySet<string>,
): SettledEvent[] {
  if (!state.entities.some(({ objectId, actor }) => actor && ids.has(objectId))) return [];
  const integratedAt = state.simulationTime;
  const now = worldContinuousAt(state, behavior, integratedAt, ids);
  return [
    ...now.needs.map(
      ({ objectId, needs }): SettledEvent => ({
        type: "needs.changed",
        payload: { objectId, ...needs },
      }),
    ),
    ...now.wellbeing.map(
      (well): SettledEvent => ({
        type: "wellbeing.integrated",
        payload: { ...well, integratedAt },
      }),
    ),
  ];
}
