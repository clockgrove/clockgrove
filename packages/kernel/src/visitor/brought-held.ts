import type { ObjectId } from "@clockgrove/contracts";
import type { MobilityState } from "./possessions.js";
import { visitorInventory } from "./possessions.js";
import { resolveVisitorTarget } from "./reach.js";
import { visitorItemById } from "./things.js";

type Place = Parameters<typeof resolveVisitorTarget>;

/** A photo or recording a player brought, within the visitor's reach or in their hands, still whole. */
export function broughtInReach(
  policy: Place[0],
  current: MobilityState,
  visitor: Place[2],
  target: string,
) {
  const resolved = resolveVisitorTarget(policy, current, visitor, target);
  if (!resolved.ok) return resolved;
  const { objectId } = resolved;
  const mediaId = visitorItemById(policy, objectId)?.media?.mediaId;
  if (mediaId === undefined)
    return {
      ok: false,
      code: "not-media",
      reason: "Do this with a photo or recording that a player brought here.",
    } as const;
  if (current.state.entities.find((entity) => entity.objectId === objectId)?.useCondition?.broken)
    return { ok: false, code: "unplayable", reason: "It is already torn up." } as const;
  return { ok: true, objectId, mediaId } as const;
}

/**
 * The same, in the visitor's own hands: only whoever holds a thing changes it, so nobody touches one
 * its maker still has.
 */
export function broughtInHand(
  policy: Place[0],
  current: MobilityState,
  visitor: Place[2],
  target: string,
): ReturnType<typeof broughtInReach> | typeof NOT_HELD {
  const found = broughtInReach(policy, current, visitor, target);
  if (!found.ok) return found;
  const held: readonly ObjectId[] = visitorInventory(current.possessions, visitor.personaId);
  return held.includes(found.objectId) ? found : NOT_HELD;
}

const NOT_HELD = {
  ok: false,
  code: "not-held",
  reason: "Take it in your own hands first.",
} as const;
