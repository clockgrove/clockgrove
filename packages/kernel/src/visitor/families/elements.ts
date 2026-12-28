import {
  DomainValidationError,
  type ThingElements,
  type VisitorElementFact,
  type WorldBehaviorPolicy,
  type WorldElements,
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
import { consentDenial, fireDenial } from "../owning.js";
import type { FactSense } from "../plain-facts.js";
import { type MobilityState, visitorInventory } from "../possessions.js";
import { type Here, resolveVisitorTarget, unknown } from "../reach.js";
import { visitorItemById } from "../things.js";
import type { ExaminedFact } from "./examining.js";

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
    !visitorItemById(policy, target.objectId)?.discoverBy
  )
    return unknown;
  const denial = consentDenial(policy, state, visitor, [objectId], undefined, "damage");
  if (denial) return denial;
  let protectedLoad:
    | ReturnType<typeof fireDenial>
    | { readonly ok: false; readonly code: string; readonly reason: string };
  const scene = elementScene(
    state,
    behavior,
    { kind: "persona", personaId: visitor.personaId },
    (id, _, alight) => {
      const collapse = policy.playerNeeds?.harmSteps?.collapse;
      if (!state.structure || (!policy.consent && !collapse)) return false;
      const map = { ...policy, spaceDefinitions: [] };
      const criticalHealth = collapse ? behavior.wellbeing?.criticalHealth : undefined;
      // Body safety applies even in worlds without property consent.
      if (collapse) {
        const plan = endangered(map, current, id, alight, criticalHealth);
        if (plan && !plan.ok && plan.code === "no-harm") {
          protectedLoad = plan;
          return true;
        }
      }
      protectedLoad = fireDenial(
        policy,
        state,
        visitor,
        (burning) => {
          const plan = endangered(map, current, id, burning, criticalHealth);
          return { affected: plan?.ok ? [...plan.affected] : [] };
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
  // Check the actual effect: filling a vessel, spilling another liquid or
  // pouring on a sealed fire is not an extinguishing act.
  if (
    target &&
    !(
      action.kind === "pour" &&
      step.ok &&
      step.changes.some(
        (change) =>
          change.kind === "put-out" && change.objectId === target.objectId && change.by === "water",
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

/** A material reading never includes the setter, elapsed burn time or sealed rules. */
export function sensedElements(
  thing: ThingElements,
  fuel: WorldElements["fuels"][number] | undefined,
  available: readonly FactSense[],
): ExaminedFact[] {
  const facts: ExaminedFact[] = [];
  const tell = (fact: string, value: string | number, words: string, ...by: FactSense[]) => {
    const senses = available.filter((sense) => by.includes(sense));
    if (senses.length) facts.push({ fact, value, words, senses });
  };
  const { heat, wetness, ash, holds, amount = 0 } = thing;
  if (wetness === "soaked") tell("wetness", wetness, "It is soaked through.", "sight", "touch");
  else tell("wetness", wetness, `It feels ${wetness}.`, "touch");
  switch (heat) {
    case "cold":
    case "warm":
      tell("heat", heat, `It feels ${heat}.`, "touch");
      break;
    case "frozen":
      tell("heat", heat, "It is frozen.", "sight", "touch");
      break;
    case "hot":
      if (fuel?.material === "wax")
        tell("heat", heat, "It is hot and has gone soft.", "sight", "touch");
      else tell("heat", heat, "It is hot to the touch.", "touch");
      break;
    case "burning":
      tell("heat", heat, "It is burning.", "sight", "touch", "smell");
      break;
    case "charred":
      if (ash) tell("heat", heat, "It has burned to ash.", "sight", "touch", "smell");
      else tell("heat", heat, "It is charred.", "sight", "smell");
      break;
  }
  if (!ash && fuel?.capacity !== undefined) {
    tell(
      "holds",
      holds ?? "nothing",
      holds ? `It holds ${holds}.` : "It is empty.",
      "sight",
      "touch",
    );
    tell("amount", amount, `It holds ${amount} of ${fuel.capacity} measures.`, "sight");
  }
  return facts;
}
