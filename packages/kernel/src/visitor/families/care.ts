import type { EventId, ObjectId, SpatialFrameId } from "@clockgrove/contracts";
import {
  findEntity,
  type VisitorIdentity,
  type WorldState,
  withResourceQuantity,
} from "@clockgrove/domain";
import { burnedReason, isAsh, usableCondition, usableResource } from "../ash.js";
import { heldAtBody, sensesOf, visitorsOf, withBody } from "../bodies.js";
import type { VisitorFamily } from "../family.js";
import type { VisitorMap } from "../map.js";
import { consentDenial } from "../owning.js";
import { applyPlayerCare, caregiverSpace } from "../player-care.js";
import { dressPlayer } from "../player-needs.js";
import { playerProfile } from "../player-profile.js";

declare module "../family.js" {
  interface VisitorFamilies {
    care: true;
  }
}

// A short manipulation, as for tearing an item. Packs can set actLengths.care.
export const careFamily: VisitorFamily<"care"> = { id: "care", lengths: { care: 10_000 } };

export type BodyAction =
  | { readonly kind: "wear" | "remove"; readonly objectId: ObjectId }
  | { readonly kind: "eat" | "drink"; readonly objectId: ObjectId }
  | { readonly kind: "condition" }
  | { readonly kind: "observe" | "treat"; readonly personaId: string }
  | { readonly kind: "injure" | "lasting" | "fatal"; readonly agree: readonly string[] };

/** A persona may have several bodies. Never choose for the visitor between two here. */
export function localPlayer(state: WorldState, actor: VisitorIdentity, personaId: string) {
  const visitors = visitorsOf(state);
  const here = caregiverSpace(state, actor);
  const matches = here && visitors.standing(here).filter((b) => b.personaId === personaId);
  return matches?.length === 1 ? matches[0] : undefined;
}

/** The declaration at the time of the act. Replay reads it from the accepted fact. */
export interface Serving {
  readonly relief: number;
  readonly urgent?: number;
}

export function decideBodyAction(
  state: WorldState,
  policy: VisitorMap | Pick<VisitorMap, "playerNeeds" | "harm">,
  actor: VisitorIdentity,
  action: BodyAction,
  cause: EventId,
  warning?: string,
  servingOrWakeFrame?: Serving | SpatialFrameId,
  departing = false,
) {
  const body = visitorsOf(state).body(actor);
  const denied = { ok: false, code: "unreachable" } as const;
  if (action.kind === "observe" || action.kind === "treat") {
    if (!policy.playerNeeds || (body && !body.needs) || !caregiverSpace(state, actor))
      return denied;
    if (action.kind === "observe") return { ok: true, state } as const;
    const target = localPlayer(state, actor, action.personaId);
    const item = target && "bodies" in policy && playerProfile(policy, state, target)?.mendedBy;
    if (
      item &&
      (!body ||
        !heldAtBody(state, body, item) ||
        isAsh(state, item) ||
        usableCondition(state, findEntity(state.entities, item))?.consumed)
    )
      return {
        ok: false,
        code: "unusable",
        reason: "You need to hold the treatment item for this body.",
      } as const;
    return target ? applyPlayerCare(state, policy, actor, target, action.kind, cause) : denied;
  }
  if (!policy.playerNeeds || !body?.needs || body.needs.diedBy) return denied;
  if (!body.spaceId || body.steppedOut) return denied;
  if (
    "objectId" in action &&
    heldAtBody(state, body, action.objectId) &&
    isAsh(state, action.objectId)
  )
    return { ok: false, code: "unusable", reason: burnedReason } as const;
  switch (action.kind) {
    case "eat":
    case "drink": {
      const serving = typeof servingOrWakeFrame === "object" ? servingOrWakeFrame : undefined;
      const thing = findEntity(state.entities, action.objectId);
      const supply = usableResource(state, thing);
      const eating = action.kind === "eat";
      const key = eating ? "hunger" : "thirst";
      const needs = body.needs;
      if (
        ("bodies" in policy &&
          playerProfile(policy, state, actor)?.needs?.includes(eating ? "food" : "water") ===
            false) ||
        !serving ||
        !needs[key] ||
        !thing ||
        !supply ||
        supply.kind !== (eating ? "food" : "water") ||
        !supply.quantity ||
        usableCondition(state, thing)?.consumed ||
        !heldAtBody(state, body, action.objectId)
      )
        return denied;
      // Replay has only the recorded serving and body rules. Live maps carry consent.
      if ("consent" in policy) {
        const denied = consentDenial(
          policy,
          state,
          { ...actor, spaceId: body.spaceId, senses: sensesOf(visitorsOf(state), actor) },
          [action.objectId],
        );
        if (denied) return denied;
      }
      const value = Math.max(0, needs[key] - serving.relief);
      const left =
        serving.urgent !== undefined && needs[key] >= serving.urgent && value < serving.urgent;
      const entities = state.entities.map((entity) =>
        entity === thing
          ? {
              ...thing,
              resource: withResourceQuantity(supply, supply.quantity - 1),
            }
          : entity,
      );
      const next = withBody(
        { ...state, entities, revision: state.revision + 1n },
        {
          ...body,
          needs: {
            ...needs,
            [key]: value,
            ...(left && {
              thresholds: {
                ...needs.thresholds,
                [eating ? "hungry" : "thirsty"]: { entered: false, at: state.simulationTime },
              },
            }),
          },
        },
      );
      return { ok: true, state: next } as const;
    }
    case "wear":
    case "remove":
      return dressPlayer(state, policy, actor, action.objectId, action.kind === "wear");
    case "condition":
      return { ok: true, state } as const;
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
        typeof servingOrWakeFrame === "string" ? servingOrWakeFrame : undefined,
        departing,
      );
  }
}
