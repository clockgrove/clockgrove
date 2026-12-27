import type { EventId, ObjectId, SpatialFrameId } from "@clockgrove/contracts";
import type { VisitorIdentity, WorldState } from "@clockgrove/domain";
import { visitorsOf } from "../bodies.js";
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
  | { readonly kind: "condition" }
  | { readonly kind: "observe" | "treat"; readonly personaId: string }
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
  policy: Pick<VisitorMap, "playerNeeds"> & {
    readonly game?: { readonly harm?: true };
  },
  actor: VisitorIdentity,
  action: BodyAction,
  cause: EventId,
  warning?: string,
  wakeFrameId?: SpatialFrameId,
) {
  const body = visitorsOf(state).body(actor);
  const denied = { ok: false, code: "unreachable" } as const;
  if (!policy.playerNeeds || !body?.needs || body.needs.diedBy) return denied;
  if (!body.spaceId || body.steppedOut) return denied;
  switch (action.kind) {
    case "wear":
    case "remove":
      return dressPlayer(state, policy, actor, action.objectId, action.kind === "wear");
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
      return applyPlayerCare(
        state,
        policy,
        actor,
        actor,
        action.kind,
        cause,
        {
          player: actor,
          agreed: action.agree,
          ...(warning && { warning }),
        },
        wakeFrameId,
      );
  }
}
