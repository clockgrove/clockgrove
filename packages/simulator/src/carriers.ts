import { decodeOpaqueId, type ObjectId, type SpaceId } from "@clockgrove/contracts";
import {
  type CarryingMap,
  type MobilityState,
  thingMass,
  visitorFact,
  visitorInventory,
  wayBears,
} from "@clockgrove/kernel";

export type Aboard = ReadonlyMap<string, ObjectId>;

export function passengers(aboard: Aboard | undefined, id: ObjectId) {
  return [...(aboard ?? [])].flatMap(([guest, carrier]) => (carrier === id ? [guest] : []));
}

/** Walking away, losing the carrier or its breaking ends the ride at that turn. */
export function stillAboard(
  aboard: Aboard,
  places: ReadonlyMap<string, SpaceId>,
  now: MobilityState,
  broken: ReadonlyMap<string, unknown>,
) {
  return new Map(
    [...aboard].filter(
      ([guest, id]) =>
        places.has(guest) &&
        !broken.has(id) &&
        now.state.entities.some(
          (e) =>
            e.objectId === id && e.spaceId === places.get(guest) && !e.containment?.containerId,
        ) &&
        !now.possessions.some((p) => p.objectId === id),
    ),
  );
}

export function journeyDenial(
  policy: CarryingMap,
  now: MobilityState,
  id: ObjectId,
  operator: string,
  riders: readonly string[],
  to: SpaceId,
  way: { readonly bears?: number } = {},
) {
  const grounds = visitorFact(policy, id, "runsOn");
  if (!Array.isArray(grounds) || !grounds.includes(visitorFact(policy, to, "ground")))
    return { code: "no-footing", reason: "The carrier cannot go on that ground." };
  const inventory = (guest: string) =>
    visitorInventory(now.possessions, decodeOpaqueId(guest, "WorldPersonaId")).reduce(
      (sum, thing) => sum + thingMass(policy, now.state, thing),
      0,
    );
  const gross = thingMass(policy, now.state, id);
  const riderMass = Number(visitorFact(policy, id, "riderMass"));
  const aboard = riders.reduce((sum, guest) => sum + riderMass + inventory(guest), 0);
  const payload = gross - Number(visitorFact(policy, id, "mass")) + aboard;
  if (!Number.isSafeInteger(payload) || payload > Number(visitorFact(policy, id, "bears")))
    return { code: "too-much", reason: "The carrier cannot move with that load." };
  if (!wayBears(way, gross + aboard + (riders.includes(operator) ? 0 : inventory(operator))))
    return { code: "too-heavy-for-way", reason: "That way will not bear the loaded carrier." };
  return undefined;
}
