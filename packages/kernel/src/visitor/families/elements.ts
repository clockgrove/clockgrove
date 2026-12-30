import {
  DomainValidationError,
  findEntity,
  type VisitorElementFact,
  type WorldBehaviorPolicy,
  type WorldState,
  waterSensitiveLight,
} from "@clockgrove/domain";
import type { ElementRefusal } from "../../elements.js";
import { endangered } from "../../world/element-damage.js";
import {
  actOnElements,
  elementScene,
  materialScene,
  worldElementRules,
} from "../../world/elements.js";
import { burnedReason, isAsh, usableProperty } from "../ash.js";
import { recordFlame } from "../bodies.js";
import type { DamageChange } from "../damage.js";
import type { VisitorFamily } from "../family.js";
import { knownByFeel } from "../knowledge.js";
import { visitorDark } from "../light.js";
import type { VisitorMap } from "../map.js";
import { burningSupports, consentDenial, fireDenial, visible } from "../owning.js";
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
    return { ok: false, code: "not-carried", reason: "You are not carrying that." } as const;
  const other = action.kind === "pour" ? action.into : action.targetId;
  const target =
    other === undefined ? undefined : resolveVisitorTarget(policy, current, visitor, other);
  if (target && !target.ok) return target;
  if (
    target &&
    !held.includes(target.objectId) &&
    visitorDark(policy, visitor.spaceId, state, visitor.senses) &&
    !knownByFeel(visitor, visitorItemById(policy, target.objectId) ?? { id: target.objectId })
  )
    return unknown;
  if (isAsh(state, objectId) || (action.kind === "hold" && target && isAsh(state, target.objectId)))
    return { ok: false, code: "no-effect", reason: burnedReason } as const;
  const denial = consentDenial(policy, state, visitor, [objectId], undefined, "damage");
  if (denial) return denial;
  let protectedLoad:
    | ReturnType<typeof fireDenial>
    | { readonly ok: false; readonly code: string; readonly reason: string };
  let forecast: readonly { change: DamageChange<undefined> }[] = [];
  const scene = elementScene(
    state,
    behavior,
    { kind: "persona", personaId: visitor.personaId },
    (id) => {
      const collapse = policy.playerNeeds?.harmSteps?.collapse;
      if (!state.structure?.some((part) => part.id === id)) return false;
      const alight = burningSupports(state);
      const map = { ...policy, spaceDefinitions: [] };
      const criticalHealth = collapse ? behavior.wellbeing?.criticalHealth : undefined;
      // Body safety applies even in worlds without property consent.
      const plan = endangered(map, current, id, alight, criticalHealth);
      if (collapse && plan && !plan.ok && plan.code === "no-harm") {
        protectedLoad = plan;
        return true;
      }
      if (plan?.ok && plan.changes.length) {
        // A visible load may have another support burning out of sight.
        const known = alight.filter((key) => visible(policy, state, visitor, key));
        const seen = known.length === alight.length ? plan : endangered(map, current, id, known);
        if (seen?.ok) {
          const actual = new Set(
            plan.changes.filter((c) => c.to === "fallen").map((c) => c.objectId),
          );
          forecast = seen.changes
            .filter((c) => c.to !== "fallen" || actual.has(c.objectId))
            .map((change) => ({ change }));
        }
      }
      if (!policy.consent) return false;
      protectedLoad = fireDenial(
        policy,
        state,
        visitor,
        (burning) => {
          const projected =
            burning.length === alight.length
              ? plan
              : endangered(map, current, id, burning, criticalHealth);
          return { affected: projected?.ok ? [...projected.affected] : [] };
        },
        true,
      );
      return !!protectedLoad;
    },
  );
  if (scene.spared(objectId, scene.actor))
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
            lit:
              usableProperty(state, visitorItemById(policy, objectId), "light")?.flame === true &&
              visitor.senses.burning.includes(objectId),
          }
        : {
            kind: "pour",
            objectId,
            spaceId: visitor.spaceId,
            ...(target && { into: target.objectId }),
          },
  };
  const step = actOnElements(worldElementRules(elements), elements, scene, fact.act);
  // The consent exception applies only when the pour actually puts out the fire.
  if (
    target &&
    !(
      action.kind === "pour" &&
      step.ok &&
      step.changes.some(
        (change) => change.kind === "put-out" && change.objectId === target.objectId,
      )
    )
  ) {
    const denied = consentDenial(policy, state, visitor, [target.objectId], undefined, "damage");
    if (denied) return denied;
    if (scene.spared(target.objectId, scene.actor))
      return { ok: false, code: "not-yours", reason: "You need the owner's permission." } as const;
  }
  if (!step.ok && protectedLoad) return protectedLoad;
  if (!step.ok) return { ok: false, code: step.code, reason: reasons[step.code] } as const;
  if (fact.act.kind === "hold") {
    const before = elements.things[fact.act.targetId];
    const after = step.elements.things[fact.act.targetId];
    if (before?.heat === after?.heat && before?.wetness === after?.wetness)
      return { ok: false, code: "no-effect", reason: reasons["no-effect"] } as const;
  }
  return {
    ok: true,
    fact,
    forecast,
    caught: step.changes.some((change) => change.kind === "caught"),
    state: contacted(state, step),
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
  return contacted(state, step);
}

function contacted(
  state: WorldState,
  step: Extract<ReturnType<typeof actOnElements>, { ok: true }>,
) {
  const next = { ...state, elements: { ...state.elements!, ...step.elements } };
  const out = step.changes.find((change) => change.kind === "put-out");
  const lamp = out && findEntity(state.entities, out.objectId);
  if (!lamp || !waterSensitiveLight(lamp)) return next;
  return { ...recordFlame(next, lamp.objectId, false), elements: next.elements };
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
