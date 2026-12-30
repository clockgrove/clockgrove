import type { EventId } from "@clockgrove/contracts";
import { isCharacter } from "@clockgrove/domain";
import { usableCondition } from "../ash.js";
import { mediaInHand } from "../brought-held.js";
import { replayVisitorUse, visitorUseDenial, visitorUseLimit } from "../effects.js";
import type { VisitorFamily } from "../family.js";
import type { VisitorMap } from "../map.js";
import { consentDenial } from "../owning.js";
import type { MobilityState } from "../possessions.js";
import { type Here, resolveVisitorTarget, unknown } from "../reach.js";
import { visitorItemById } from "../things.js";

/** A shove records contact without moving the target. Only a resident takes offence. */
export function decideVisitorShove(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  id: string,
  kind: "resident" | "thing" = "resident",
) {
  const found = resolveVisitorTarget(policy, current, visitor, id);
  if (!found.ok) return found;
  const { spaceId } = visitor;
  const target = current.state.entities.find(({ objectId }) => objectId === found.objectId);
  if (!target || target.spaceId !== spaceId) return unknown;
  if (
    kind === "thing" &&
    (target.heldBy ||
      target.containment?.containerId ||
      current.possessions.some((one) => one.objectId === target.objectId))
  )
    return unknown;
  if (isCharacter(target) !== (kind === "resident")) return unknown;
  return { ok: true, transition: { spaceId, targetId: found.objectId, use: "shove" } } as const;
}

export function decideVisitorUse(...args: Parameters<typeof visitorUseLimit>) {
  const [policy, current, visitor] = args;
  const limit = visitorUseLimit(...args);
  if (!limit.ok) return limit;
  const { transition, previous, grade } = limit;
  const denial = visitorUseDenial(policy, current.state, visitor.senses, previous, transition);
  if (denial) return denial;
  return {
    ok: true,
    transition,
    grade,
    state: replayVisitorUse(current.state, transition),
  } as const;
}

/**
 * Tears up or breaks a photo, recording or film in the visitor's hands: it stays, broken for good by
 * `eventId`. The pack's conditions on breaking it hold as for any other break.
 */
export function tearThing(eventId: EventId, ...place: Parameters<typeof mediaInHand>) {
  const held = mediaInHand(...place);
  if (!held.ok) return held;
  const { objectId: targetId, mediaId } = held;
  const [policy, { state }, visitor] = place;
  const theirs = consentDenial(policy, state, visitor, [targetId]);
  if (theirs) return theirs;
  if (visitorItemById(policy, targetId)?.protected)
    return { ok: false, code: "sealed", reason: "That condition is final." } as const;
  const entity = state.entities.find(({ objectId }) => objectId === targetId)!;
  const { spaceId } = entity;
  const useCondition = usableCondition(state, entity);
  const transition = {
    targetId,
    spaceId,
    use: "tear",
    condition: { ...useCondition, broken: true, damageEventId: eventId },
  } as const;
  const denial = visitorUseDenial(policy, state, visitor.senses, useCondition, transition);
  if (denial) return denial;
  return {
    ok: true,
    transition,
    /** The media item its file and words are, when a player brought it. */
    mediaId,
    state: replayVisitorUse(state, transition),
  } as const;
}

declare module "../family.js" {
  interface VisitorFamilies {
    using: true;
  }
}

export const usingFamily: VisitorFamily<"using"> = {
  id: "using",
  lengths: { shove: 0, tear: 10_000, use: 60_000 },
};
