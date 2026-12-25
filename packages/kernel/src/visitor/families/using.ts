import type { ObjectId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { broughtInHand } from "../brought-held.js";
import {
  replayVisitorUse,
  type VisitorUseTransition,
  visitorUseDenial,
  visitorUseLimit,
} from "../effects.js";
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

/** Tears up or breaks a brought photo or recording in the visitor's hands: it stays, broken for good. */
export function tearThing(
  policy: Parameters<typeof broughtInHand>[0],
  current: Parameters<typeof broughtInHand>[1],
  visitor: Parameters<typeof broughtInHand>[2],
  target: string,
): Exclude<ReturnType<typeof broughtInHand>, { ok: true }> | Torn {
  const held = broughtInHand(policy, current, visitor, target);
  if (!held.ok) return held;
  const { objectId: targetId } = held;
  const { useCondition, spaceId } = current.state.entities.find(
    ({ objectId }) => objectId === targetId,
  )!;
  const transition = {
    targetId,
    spaceId,
    use: "tear",
    condition: { ...useCondition, broken: true },
  } as const;
  return { ok: true, transition, state: replayVisitorUse(current.state, transition) };
}

interface Torn {
  readonly ok: true;
  readonly transition: Omit<VisitorUseTransition, "personaId" | "toolId" | "use"> & {
    readonly targetId: ObjectId;
    readonly use: "tear";
  };
  readonly state: WorldState;
}

declare module "../family.js" {
  interface VisitorFamilies {
    using: true;
  }
}

export const usingFamily: VisitorFamily<"using"> = { id: "using" };
