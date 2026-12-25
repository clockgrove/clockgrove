import { mediaInHand } from "../brought-held.js";
import { replayVisitorUse, visitorUseDenial, visitorUseLimit } from "../effects.js";
import type { VisitorFamily } from "../family.js";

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

/** Tears up or breaks a photo, recording or film in the visitor's hands: it stays, broken for good. */
export function tearThing(...place: Parameters<typeof mediaInHand>) {
  const held = mediaInHand(...place);
  if (!held.ok) return held;
  const { objectId: targetId, mediaId } = held;
  const { state } = place[1];
  const { useCondition, spaceId } = state.entities.find(({ objectId }) => objectId === targetId)!;
  const transition = {
    targetId,
    spaceId,
    use: "tear",
    condition: { ...useCondition, broken: true },
  } as const;
  return {
    ok: true,
    transition,
    /** The desk item its file and words are, when a player brought it. */
    mediaId,
    state: replayVisitorUse(state, transition),
  } as const;
}

declare module "../family.js" {
  interface VisitorFamilies {
    using: true;
  }
}

export const usingFamily: VisitorFamily<"using"> = { id: "using" };
