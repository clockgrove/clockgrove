import type { EventId, ObjectId } from "@clockgrove/contracts";
import type { VisitorIdentity, WorldState } from "@clockgrove/domain";
import { returnBody, stepOutBody, visitorsOf } from "../bodies.js";
import type { VisitorFamily } from "../family.js";
import type { VisitorMap } from "../map.js";
import { applyPlayerCare } from "../player-care.js";
import { dressPlayer } from "../player-needs.js";

declare module "../family.js" {
  interface VisitorFamilies {
    care: true;
  }
}

// A short manipulation, as for tearing an item. Packs can set actLengths.care.
export const careFamily: VisitorFamily<"care"> = { id: "care", lengths: { care: 10_000 } };

export type BodyAction =
  | { readonly kind: "wear" | "remove"; readonly objectId: ObjectId }
  | { readonly kind: "step-out" | "return" | "condition" }
  | { readonly kind: "follow" | "observe" | "treat"; readonly personaId: string }
  | { readonly kind: "injure" | "lasting" | "fatal"; readonly agree: readonly string[] };

/** A persona may have several bodies. Never choose for the visitor between two here. */
export function localPlayer(state: WorldState, actor: VisitorIdentity, personaId: string) {
  const visitors = visitorsOf(state);
  const here = visitors.body(actor)?.spaceId;
  const matches = here && visitors.standing(here).filter((b) => b.personaId === personaId);
  return matches?.length === 1 ? matches[0] : undefined;
}

export function decideBodyAction(
  state: WorldState,
  policy: Pick<VisitorMap, "playerNeeds" | "steppedOutBody"> & {
    readonly game?: { readonly harm?: true };
  },
  actor: VisitorIdentity,
  action: BodyAction,
  cause: EventId,
  warning?: string,
) {
  const body = visitorsOf(state).body(actor);
  const denied = { ok: false, code: "unreachable" } as const;
  if (!policy.playerNeeds || !body?.needs || body.needs.diedBy) return denied;
  if (action.kind === "return")
    return body.steppedOut ? ({ ok: true, state: returnBody(state, actor) } as const) : denied;
  if (!body.spaceId || body.steppedOut) return denied;
  switch (action.kind) {
    case "wear":
    case "remove":
      return dressPlayer(state, policy, actor, action.objectId, action.kind === "wear");
    case "step-out":
    case "follow": {
      const leader =
        action.kind === "follow" ? localPlayer(state, actor, action.personaId) : undefined;
      if (
        action.kind === "follow" &&
        (policy.steppedOutBody !== "follow" || !leader || leader === body || leader.needs?.diedBy)
      )
        return denied;
      return { ok: true, state: stepOutBody(state, actor, cause, policy, leader) } as const;
    }
    case "condition":
    case "observe":
      return { ok: true, state } as const;
    case "treat": {
      const target = localPlayer(state, actor, action.personaId);
      return target ? applyPlayerCare(state, policy, actor, target, action.kind, cause) : denied;
    }
    case "injure":
    case "lasting":
    case "fatal":
      return applyPlayerCare(state, policy, actor, actor, action.kind, cause, {
        player: actor,
        agreed: action.agree,
        ...(warning && { warning }),
      });
  }
}
