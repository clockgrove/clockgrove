import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { isBuiltInKind, type WorldBehaviorPolicy, type WorldEntity } from "@clockgrove/domain";
import {
  type AmountRefusal,
  divideAmount,
  joinAmounts,
  makeAmount,
  singleOut,
} from "../../world/amount-rules.js";
import { amountActs } from "../../world/amounts.js";
import {
  amountDecision,
  canCarry,
  heldAmounts,
  loosens,
  partFor,
  type VisitorAmountDecision,
} from "../amounts.js";
import type { VisitorFamily } from "../family.js";
import type { VisitorSenses } from "../knowledge.js";
import {
  type InstalledMap,
  type MobilityAction,
  type MobilityState,
  type Possession,
  resolve,
  visitorInventory,
} from "../possessions.js";
import { visitorTargetDenial } from "../reach.js";

/** What a visitor asks of an amount ([amounts](../../../../domain/docs/amounts.md)). */
export type VisitorAmountAction =
  | { readonly kind: "amount-divide"; readonly objectId: string; readonly quantity: number }
  | { readonly kind: "amount-join"; readonly objectId: string; readonly withObjectId: string }
  | { readonly kind: "amount-single"; readonly objectId: string }
  | {
      readonly kind: "amount-give";
      readonly objectId: string;
      readonly quantity: number;
      /** Another visitor here, or a character here who takes gifts. */
      readonly to: string;
    }
  | { readonly kind: "amount-make"; readonly recipeId: string; readonly times: number };

interface Asker {
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
  readonly senses?: VisitorSenses;
  readonly roles: readonly string[];
  readonly presentPersonas: readonly WorldPersonaId[];
}

const refuse = (code: string, reason: string) => ({ ok: false, code, reason }) as const;
const ruled = ({ reason }: AmountRefusal) => refuse("not-possible", reason);

/** Decides one act of a visitor on amounts. It reads no clock and no random stream. */
export function decideVisitorAmount(
  world: WorldBehaviorPolicy,
  policy: InstalledMap,
  current: MobilityState,
  visitor: Asker,
  action: VisitorAmountAction,
): VisitorAmountDecision {
  const { state, possessions } = current;
  const { personaId, spaceId, senses } = visitor;
  if (world.amounts === undefined)
    return refuse("no-amounts", "Nothing here comes in amounts you can handle.");
  const holding = new Set<string>(visitorInventory(possessions, personaId));
  /** A thing the visitor holds, or one lying loose where they stand that they may move. */
  const atHand = (id: string, kind: MobilityAction["kind"]) => {
    const denial = visitorTargetDenial(
      policy,
      state,
      spaceId,
      id as ObjectId,
      senses && { personaId, senses },
    );
    if (denial) return denial;
    const entity = state.entities.find((entry) => entry.objectId === id);
    if (
      entity === undefined ||
      entity.spaceId !== spaceId ||
      entity.containment?.containerId !== undefined ||
      (!holding.has(id) && possessions.some(({ objectId }) => objectId === id))
    )
      return refuse("unavailable", "That is not in your hands or lying loose here.");
    const act = { kind, objectId: entity.objectId } as MobilityAction;
    const denied = resolve(policy, visitor, act, [entity]).denial;
    return denied === null ? { ok: true as const, entity } : refuse("policy-denied", denied);
  };
  const leads = (entity: WorldEntity) =>
    entity.needs !== undefined || entity.conversationMode !== undefined;
  const pickup = (objectId: ObjectId) => ({ kind: "pickup", objectId }) as const;
  const fixed = refuse("anchored", "Those must stay where they are.");
  /**
   * Refuses a decision that would take units further than their archetype goes, or leave the visitor
   * with more than they can carry.
   */
  const carried = (decision: VisitorAmountDecision): VisitorAmountDecision => {
    if (!decision.ok) return decision;
    if (loosens(policy, state, decision.fact.changes)) return fixed;
    const taken = decision.hands.filter(({ kind }) => kind === "pickup");
    const after: readonly Possession[] = [
      ...possessions.filter(({ objectId }) => !decision.spent.includes(objectId)),
      ...taken.map(({ objectId }) => ({
        objectId,
        holder: { kind: "persona" as const, personaId },
      })),
    ];
    return canCarry(policy, { state: decision.state, possessions: after }, personaId)
      ? decision
      : refuse("too-much", "That would be more than you can carry.");
  };

  switch (action.kind) {
    case "amount-divide":
    case "amount-single": {
      const from = atHand(action.objectId, "pickup");
      if (!from.ok) return from;
      if (leads(from.entity))
        return refuse("not-yours", "They go where they choose; you cannot part them.");
      const divided =
        action.kind === "amount-single"
          ? singleOut(world, state, action.objectId)
          : divideAmount(world, state, action);
      if (!divided.ok) return ruled(divided);
      // What was in the visitor's hands stays in them.
      const hands = holding.has(action.objectId) ? [pickup(divided.change.payload.objectId)] : [];
      return carried(amountDecision(current, { personaId, changes: [divided.change] }, hands));
    }
    case "amount-join": {
      const from = atHand(action.objectId, "pickup");
      if (!from.ok) return from;
      const to = atHand(action.withObjectId, "drop");
      if (!to.ok) return to;
      const joined = joinAmounts(world, state, {
        fromObjectId: action.objectId,
        toObjectId: action.withObjectId,
      });
      if (!joined.ok) return ruled(joined);
      return carried(amountDecision(current, { personaId, changes: [joined.change] }));
    }
    case "amount-give": {
      const from = atHand(action.objectId, "give");
      if (!from.ok) return from;
      if (!holding.has(action.objectId))
        return refuse("not-held", "You are not carrying that object.");
      const part = partFor(world, state, from.entity, action.quantity);
      if (!part.ok) return refuse("not-possible", part.reason);
      if (loosens(policy, state, part.changes)) return fixed;
      const persona = visitor.presentPersonas.find((present) => present === action.to);
      const recipient =
        persona === undefined
          ? ({ kind: "character", objectId: action.to as ObjectId } as const)
          : ({ kind: "persona", personaId: persona } as const);
      const give = { kind: "give", objectId: part.objectId, recipient } as const;
      return amountDecision(current, { personaId, changes: part.changes }, [give]);
    }
    case "amount-make": {
      const recipe = world.amounts.recipes?.find(({ id }) => id === action.recipeId);
      const held = heldAmounts(current, personaId).filter(
        (entity) => !leads(entity) && entity.spaceId === spaceId,
      );
      // Food and water are made into something held that holds them; the rest is a new thing here.
      const into = isBuiltInKind(recipe?.makes.kind ?? "")
        ? held.find(({ resource }) => resource?.kind === recipe?.makes.kind)
        : undefined;
      const made = makeAmount(world, state, {
        actorId: personaId,
        recipeId: action.recipeId,
        times: action.times,
        sources: held.filter((entity) => entity !== into),
        into,
      });
      if (!made.ok) return ruled(made);
      return amountDecision(current, { personaId, changes: [made.change] });
    }
  }
}

declare module "../family.js" {
  interface VisitorFamilies {
    amounts: true;
  }
}

export const amountsFamily: VisitorFamily<"amounts"> = { id: "amounts", world: amountActs };
