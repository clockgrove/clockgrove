import {
  DomainValidationError,
  type VisitorElementFact,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import type { ElementRefusal } from "../../elements.js";
import { endangered } from "../../world/element-damage.js";
import {
  actOnElements,
  elementScene,
  materialScene,
  worldElementRules,
} from "../../world/elements.js";
import type { VisitorFamily } from "../family.js";
import { visitorDark } from "../light.js";
import type { VisitorMap } from "../map.js";
import { consentDenial } from "../owning.js";
import { type MobilityState, visitorInventory } from "../possessions.js";
import { type Here, resolveVisitorTarget, unknown } from "../reach.js";
import { visitorItemById } from "../things.js";

export type VisitorElementAction =
  | { readonly kind: "pour"; readonly objectId: string; readonly into?: string }
  | { readonly kind: "hold"; readonly objectId: string; readonly targetId: string };

const reasons: Record<ElementRefusal, string> = {
  "no-effect": "That will not heat it.",
  "not-a-holder": "That cannot hold anything.",
  empty: "That holder is empty.",
  mixed: "Those contents would mix.",
  sealed: "Those contents are sealed.",
  "invalid-action": "Choose two different things.",
  upholds: "You do not have permission to burn that.",
};

export function decideVisitorElement(
  behavior: WorldBehaviorPolicy,
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  action: VisitorElementAction,
) {
  const { state } = current;
  const { elements } = state;
  if (!elements) return unknown;
  const source = resolveVisitorTarget(policy, current, visitor, action.objectId);
  if (!source.ok) return source;
  const { objectId } = source;
  const held = visitorInventory(current.possessions, visitor.personaId);
  if (!held.includes(objectId))
    return { ok: false, code: "not-carried", reason: "Pick it up first." } as const;
  const other = action.kind === "pour" ? action.into : action.targetId;
  const target =
    other === undefined ? undefined : resolveVisitorTarget(policy, current, visitor, other);
  if (target && !target.ok) return target;
  if (
    target &&
    !held.includes(target.objectId) &&
    visitorDark(policy, visitor.spaceId, state, visitor.senses) &&
    !visitorItemById(policy, target.objectId)?.discoverBy
  )
    return unknown;
  const ids = target ? [objectId, target.objectId] : [objectId];
  const denial = consentDenial(policy, state, visitor, ids);
  if (denial) return denial;
  let protectedLoad:
    | ReturnType<typeof consentDenial>
    | { readonly ok: false; readonly code: string; readonly reason: string };
  const scene = elementScene(
    state,
    behavior,
    { kind: "persona", personaId: visitor.personaId },
    (id, _, alight) => {
      const collapse = policy.playerNeeds?.harmSteps?.collapse;
      if (!state.structure || (!policy.consent && !collapse)) return false;
      const plan = endangered(
        { ...policy, spaceDefinitions: [] },
        current,
        id,
        alight,
        collapse ? behavior.wellbeing?.criticalHealth : undefined,
      );
      if (!plan) return false;
      if (!plan.ok) {
        if (collapse && plan.code === "no-harm") protectedLoad = plan;
        return !!protectedLoad;
      }
      protectedLoad = consentDenial(policy, state, visitor, plan.affected, undefined, true);
      return !!protectedLoad;
    },
  );
  if (ids.some((id) => scene.spared(id, scene.actor)))
    return { ok: false, code: "not-yours", reason: "You need the owner's permission." } as const;
  const fact: VisitorElementFact = {
    kind: "elements",
    actor: scene.actor,
    act:
      action.kind === "hold"
        ? {
            kind: "hold",
            objectId,
            targetId: target!.objectId,
            lit: visitor.senses.burning.includes(objectId),
          }
        : {
            kind: "pour",
            objectId,
            spaceId: visitor.spaceId,
            ...(target && { into: target.objectId }),
          },
  };
  const step = actOnElements(worldElementRules(elements), elements, scene, fact.act);
  if (!step.ok && protectedLoad) return protectedLoad;
  if (!step.ok) return { ok: false, code: step.code, reason: reasons[step.code] } as const;
  return {
    ok: true,
    fact,
    state: { ...state, elements: { ...elements, ...step.elements } },
  } as const;
}

export function applyVisitorElementFact(state: WorldState, fact: VisitorElementFact): WorldState {
  const before = state.elements;
  const step =
    before &&
    actOnElements(
      worldElementRules(before),
      before,
      materialScene(state, fact.actor, () => false),
      fact.act,
    );
  if (!before || !step?.ok) throw new DomainValidationError("fact.act", "invalid material action");
  return { ...state, elements: { ...before, ...step.elements } };
}

declare module "../map.js" {
  interface VisitorMap {
    /** Material facts the pack lets players try but never tells them. */
    readonly secretElements?: ReadonlySet<string>;
  }
}

declare module "../family.js" {
  interface VisitorFamilies {
    elements: true;
  }
}
export const elementsFamily: VisitorFamily<"elements"> = {
  id: "elements",
  lengths: { pour: 10_000, hold: 10_000 },
};
