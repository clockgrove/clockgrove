import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { isAsh } from "./ash.js";
import {
  type Body,
  type CarryingMap,
  carriedLoad,
  peopleToLift,
  thingMass,
  UNITS_PER_HAND,
  visitorFact,
  wayBears,
} from "./loads.js";

/** The operator holds the carrier for the crossing. In a lift, the other
 * bearers' belongings are alongside, and the operator is the one leading. */
export function carrierDenial(
  policy: CarryingMap,
  state: WorldState,
  body: Body,
  inventory: readonly ObjectId[],
  alongside: readonly ObjectId[],
  to: SpaceId,
  way: { readonly bears?: number } = {},
) {
  const carriers = inventory.filter(
    (id) => !isAsh(state, id) && visitorFact(policy, id, "propulsion"),
  );
  if (!carriers.length) return;
  const id = carriers[0]!;
  if (carriers.length > 1)
    return { code: "too-much", reason: "You can move only one carrier at a time." } as const;
  const propulsion = visitorFact(policy, id, "propulsion");
  const grounds = visitorFact(policy, id, "runsOn");
  if (!Array.isArray(grounds) || !grounds.includes(visitorFact(policy, to, "ground")))
    return { code: "no-footing", reason: "The carrier cannot go on that ground." } as const;
  const held = inventory.filter((item) => item !== id);
  const hands = propulsion === "ride" ? 0 : propulsion === "drive" ? 1 : 2;
  if (
    carriedLoad(policy, state, body, held).units + hands * UNITS_PER_HAND >
    body.hands * UNITS_PER_HAND
  )
    return { code: "too-laden", reason: "You need more free hands to move the carrier." } as const;
  const crew = state.lifts?.find((lift) => lift.up && lift.objectId === id)?.bearers.length ?? 1;
  if (crew !== peopleToLift(policy, id))
    return { code: "too-much", reason: "The carrier needs its full crew." } as const;
  const riders = crew - (propulsion === "pull" ? 1 : 0);
  const grams = (things: readonly ObjectId[]) =>
    [...new Set(things)].reduce((total, thing) => total + thingMass(policy, state, thing), 0);
  const weight =
    thingMass(policy, state, id) +
    riders * Number(visitorFact(policy, id, "riderMass")) +
    grams(alongside);
  const operator = grams(held);
  const payload =
    weight - Number(visitorFact(policy, id, "mass")) + (propulsion === "pull" ? 0 : operator);
  if (!Number.isSafeInteger(payload) || payload > Number(visitorFact(policy, id, "bears")))
    return { code: "too-much", reason: "The carrier cannot move with that load." } as const;
  if (!wayBears(way, weight + operator))
    return {
      code: "too-heavy-for-way",
      reason: "That way will not bear the loaded carrier.",
    } as const;
  return undefined;
}
