import type { ObjectId } from "@clockgrove/contracts";
import { burnedReason, isAsh } from "./ash.js";
import type { MobilityState } from "./possessions.js";
import { visitorInventory } from "./possessions.js";
import { resolveVisitorTarget } from "./reach.js";
import { visitorItemById } from "./things.js";

type Place = Parameters<typeof resolveVisitorTarget>;

/** A photo, recording or film within the visitor's reach or in their hands, still whole. */
function mediaInReach(policy: Place[0], current: MobilityState, visitor: Place[2], target: string) {
  const resolved = resolveVisitorTarget(policy, current, visitor, target);
  if (!resolved.ok) return resolved;
  const { objectId } = resolved;
  const media = visitorItemById(policy, objectId)?.media;
  if (media === undefined)
    return {
      ok: false,
      code: "not-media",
      reason: "Do this with a photo or a recording.",
    } as const;
  if (isAsh(current.state, objectId))
    return { ok: false, code: "unplayable", reason: burnedReason } as const;
  if (current.state.entities.find((entity) => entity.objectId === objectId)?.useCondition?.broken)
    return { ok: false, code: "unplayable", reason: "It is already torn up." } as const;
  // Only what a player brought names an item of the world.
  return { ok: true, objectId, mediaId: media.mediaId } as const;
}

/** One that a player brought: what the world's author put there is not a player's to add to. */
export function broughtInReach(...place: Parameters<typeof mediaInReach>) {
  return brought(mediaInReach(...place));
}

/**
 * The same, in the visitor's own hands: only whoever holds a thing changes it, so nobody touches one
 * its maker still has.
 */
export function broughtInHand(...place: Parameters<typeof mediaInReach>) {
  const found = broughtInReach(...place);
  return found.ok ? inHand(found, ...place) : found;
}

/** Any photo, recording or film in the visitor's own hands, a player's or the author's. */
export function mediaInHand(...place: Parameters<typeof mediaInReach>) {
  const found = mediaInReach(...place);
  return found.ok ? inHand(found, ...place) : found;
}

function inHand<Found extends { readonly objectId: ObjectId }>(
  found: Found,
  ...[, current, visitor]: Parameters<typeof mediaInReach>
) {
  const held: readonly ObjectId[] = visitorInventory(current.possessions, visitor.personaId);
  return held.includes(found.objectId) ? found : NOT_HELD;
}

function brought(found: ReturnType<typeof mediaInReach>) {
  if (!found.ok) return found;
  const { mediaId } = found;
  return mediaId === undefined ? NOT_BROUGHT : { ...found, mediaId };
}

const NOT_BROUGHT = {
  ok: false,
  code: "not-media",
  reason: "Do this with a photo or recording that a player brought here.",
} as const;

const NOT_HELD = {
  ok: false,
  code: "not-held",
  reason: "Take it in your own hands first.",
} as const;
