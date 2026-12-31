// package-export: *

import type { EventId, ObjectId } from "@clockgrove/contracts";
import {
  coldReading,
  createWorldState,
  DomainValidationError,
  discomfortThreshold,
  playerWarmth,
  recordColdCrossings,
  type VisitorBody,
  type VisitorIdentity,
  visitorKey,
  type WorldBehaviorPolicy,
  type WorldState,
  wetThreshold,
} from "@clockgrove/domain";
import {
  integrateWellbeingWithCrossings,
  playerWellbeingSnapshotOf,
  playerWellbeingSystemState,
} from "../systems/wellbeing/index.js";
import { integratePhysical } from "../world/continuous.js";
import { isAsh } from "./ash.js";
import { heldAtBody, visitorsOf, withBody } from "./bodies.js";
import type { VisitorMap } from "./map.js";
import { playerProfile } from "./player-profile.js";

/** Decision: food whose `feeds` the pack leaves out takes a fifth of the longest hunger away. */
export const PLAIN_FEEDS = 2_000;

export function canDressPlayer(
  state: WorldState,
  map: Pick<VisitorMap, "playerNeeds">,
  visitor: VisitorIdentity,
  objectId: ObjectId,
  wear: boolean,
) {
  const visitors = visitorsOf(state);
  const body = visitors.body(visitor);
  if (
    !body?.spaceId ||
    body.steppedOut ||
    !body.needs ||
    body.needs.diedBy ||
    !map.playerNeeds?.clothing?.includes(objectId) ||
    isAsh(state, objectId) ||
    !heldAtBody(state, body, objectId) ||
    (wear
      ? visitors.using(body.personaId).some((b) => b.needs?.worn.includes(objectId))
      : !body.needs.worn.includes(objectId))
  )
    return false;
  return true;
}

export function dressPlayer(
  state: WorldState,
  map: Pick<VisitorMap, "playerNeeds">,
  visitor: VisitorIdentity,
  objectId: ObjectId,
  wear: boolean,
) {
  if (!canDressPlayer(state, map, visitor, objectId, wear))
    return { ok: false, code: "cannot-dress" } as const;
  const body = visitorsOf(state).body(visitor)!;
  const needs = body.needs!;
  const worn = wear ? [...needs.worn, objectId].sort() : needs.worn.filter((id) => id !== objectId);
  return { ok: true, state: withBody(state, { ...body, needs: { ...needs, worn } }) } as const;
}

type Dangers = NonNullable<VisitorMap["playerNeeds"]>["dangers"];

/** Private to this visitor. Compare adjacent placements or elapsed events, including entry at zero. */
export function playerDangerWarnings(
  before: VisitorBody | undefined,
  after: VisitorBody,
  dangers: Dangers,
): readonly string[] {
  if (!after.spaceId || !after.needs || after.needs.diedBy) return [];
  const danger = dangers?.find((d) => d.spaceId === after.spaceId);
  if (!danger) return [];
  const from =
    before && visitorKey(before) === visitorKey(after) && before.spaceId === after.spaceId
      ? (before.needs?.exposureMs ?? 0)
      : -1;
  const to = after.needs.exposureMs ?? 0;
  return danger.warnings.filter((w) => from < w.afterMs && w.afterMs <= to).map((w) => w.text);
}

/** Fold a clock change before any movement or transfer at the new time. Use the old weather. */
export function settlePlayerNeeds(
  before: WorldState,
  after: WorldState,
  policy: WorldBehaviorPolicy,
  cause: EventId,
  dangers?: Dangers,
  bodies?: VisitorMap["bodies"],
): WorldState {
  const through = after.simulationTime;
  if (
    through === before.simulationTime ||
    !after.visitors?.some((b) => b.spaceId && b.needs && !b.needs.diedBy)
  )
    return after;
  const { environment, wellbeing, decisionIntervalMs } = policy;
  const record = before.environment;
  if (!environment || !wellbeing || !record || through < before.simulationTime)
    throw new DomainValidationError("state.visitors", "invalid player needs interval");
  const warm = playerWarmth(before);
  const bySpace = dangers && new Map(dangers.map((d) => [d.spaceId, d]));
  const visitors = after.visitors.map((body) => {
    const needs = body.needs;
    if (!body.spaceId || !needs || needs.diedBy) return body;
    if (needs.integratedAt !== before.simulationTime)
      throw new DomainValidationError("state.visitors", "unsettled player needs");
    const danger = bySpace?.get(body.spaceId);
    const fatalAt =
      danger && before.simulationTime + BigInt(danger.fatalAfterMs - (needs.exposureMs ?? 0));
    const protectedFromCold = warm(body);
    const initialCold = coldReading(
      needs,
      !protectedFromCold && needs.wetness >= discomfortThreshold(environment),
      before.simulationTime,
    );
    const selected = bodies && playerProfile({ bodies }, before, body)?.needs;
    const food = selected?.includes("food") ?? true;
    const water = selected?.includes("water") ?? true;
    const physical = food ? policy : { ...policy, hungerPerInterval: 0 };
    const result = integrateWellbeingWithCrossings(
      {
        objectId: visitorKey(body),
        environment,
        wellbeing: selected
          ? {
              ...wellbeing,
              ...(!food && { urgentHunger: 10001 }),
              ...(!water && { urgentThirst: 10001, thirstPerInterval: 0 }),
            }
          : wellbeing,
        decisionIntervalMs,
        integrate: (current, protection, rain, to) =>
          integratePhysical(current, protection, rain, to, physical),
      },
      playerWellbeingSystemState({
        ...needs,
        protection: protectedFromCold ? 10000 : 0,
        rain: before.weather.rainIntensity,
        rainUntil: record.nextWeatherBoundary,
      }),
      before.simulationTime,
      through,
      { ...needs.thresholds, ...(initialCold && { cold: initialCold }) },
      fatalAt,
    );
    const exposureMs =
      danger &&
      Math.min(
        danger.fatalAfterMs,
        (needs.exposureMs ?? 0) + Number(through - before.simulationTime),
      );
    const fatal = danger && exposureMs === danger.fatalAfterMs;
    const thresholds = result.thresholds!;
    const discomfort = thresholds.uncomfortable;
    if (!protectedFromCold && discomfort && discomfort.at > before.simulationTime)
      thresholds.cold = discomfort;
    const sick = !needs.illness && (fatal || result.enteredCritical);
    if (sick) thresholds.ill = { entered: true, at: result.firstCritical?.at ?? through };
    return {
      ...body,
      needs: {
        ...needs,
        ...playerWellbeingSnapshotOf(result.state),
        integratedAt: through,
        ...(Object.keys(thresholds).length && { thresholds }),
        ...(exposureMs !== undefined && { exposureMs }),
        ...(sick && { illness: cause }),
        ...(sick &&
          result.firstCritical?.signs.length && { illnessSigns: result.firstCritical.signs }),
      },
    };
  });
  return createWorldState(recordColdCrossings({ ...after, visitors }));
}

export function playerCondition(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  visitor: VisitorIdentity,
  map: Pick<VisitorMap, "bodies"> = {},
) {
  const body = visitorsOf(state).body(visitor);
  const needs = body?.needs;
  if (!body?.spaceId || !needs || !policy.wellbeing || !policy.environment) return undefined;
  const profile = playerProfile(map, state, visitor);
  const hunger = profile?.needs?.includes("food") === false ? 0 : needs.hunger;
  const thirst = profile?.needs?.includes("water") === false ? 0 : needs.thirst;
  const warm = playerWarmth(state)(body);
  const cold = !warm && needs.wetness >= discomfortThreshold(policy.environment);
  const crossing = coldReading(needs, cold, state.simulationTime);
  return {
    hunger,
    thirst,
    health: needs.health,
    wetness: needs.wetness,
    worn: needs.worn.filter((id) => !isAsh(state, id)),
    hungry: hunger >= (policy.wellbeing.urgentHunger ?? Infinity),
    thirsty: thirst >= (policy.wellbeing.urgentThirst ?? Infinity),
    wet: needs.wetness >= wetThreshold(policy.environment),
    critical: needs.health < policy.wellbeing.criticalHealth,
    ill: !!needs.illness,
    injured: !!needs.injury,
    thresholds: Object.entries({ ...needs.thresholds, cold: crossing }).flatMap(
      ([need, crossing]) =>
        crossing &&
        !(need === "hungry" && profile?.needs?.includes("food") === false) &&
        !(need === "thirsty" && profile?.needs?.includes("water") === false)
          ? [{ need, entered: crossing.entered, at: crossing.at.toString() }]
          : [],
    ),
    warm,
    cold,
    tired:
      ((body.tiredUntil ?? 0n) > state.simulationTime && profile?.tiredness !== false) ||
      hunger >= (policy.wellbeing.urgentHunger ?? Infinity) ||
      thirst >= (policy.wellbeing.urgentThirst ?? Infinity),
    fatal: needs.health === 0 && !needs.diedBy,
  };
}
