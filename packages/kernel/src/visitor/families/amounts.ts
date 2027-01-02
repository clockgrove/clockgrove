import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  type AmountRecipe,
  characterHolder,
  isBuiltInKind,
  ownerOf,
  owns,
  passTo,
  personaHolder,
  type WorldBehaviorPolicy,
  type WorldEntity,
} from "@clockgrove/domain";
import {
  type AmountRefusal,
  divideAmount,
  joinAmounts,
  makeAmount,
  mostTimes,
  singleOut,
} from "../../world/amount-rules.js";
import { amountActs } from "../../world/amounts.js";
import {
  amountDecision,
  canCarry,
  divisibleAmount,
  heldAmounts,
  loosens,
  mostApart,
  partFor,
  type VisitorAmountDecision,
} from "../amounts.js";
import { usableResource } from "../ash.js";
import type { VisitorFamily } from "../family.js";
import type { VisitorSenses } from "../knowledge.js";
import { consentDenial } from "../owning.js";
import {
  type InstalledMap,
  type MobilityAction,
  type MobilityState,
  type Possession,
  resolve,
  visitorInventory,
} from "../possessions.js";
import { visitorTargetDenial } from "../reach.js";
import { visitorItemById } from "../things.js";

/** What a visitor asks of an amount ([amounts](../../../../domain/docs/amounts.md)). */
export { clashChoices, prepareClash } from "../clash.js";
export type ClashAction = {
  readonly kind: "amount-clash";
  readonly id: string;
};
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
  readonly resident?: boolean;
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
  readonly senses: VisitorSenses;
  readonly roles: readonly string[];
  readonly presentPersonas: readonly WorldPersonaId[];
}

const refuse = (code: string, reason: string) => ({ ok: false, code, reason }) as const;
const ruled = ({ reason }: AmountRefusal) => refuse("not-possible", reason);

const leads = (entity: WorldEntity) =>
  entity.actor !== undefined || entity.conversationMode !== undefined;

/** What a visitor makes a recipe from, what of it must not be used up, and what takes what is made. */
function makings(
  policy: InstalledMap,
  current: MobilityState,
  { personaId, spaceId }: Asker,
  recipe: AmountRecipe | undefined,
) {
  const held = heldAmounts(current, personaId).filter(
    (entity) => !leads(entity) && entity.spaceId === spaceId,
  );
  // Food and water are made into something held that holds them; the rest is a new thing here.
  const into = isBuiltInKind(recipe?.makes.kind ?? "")
    ? held.find((thing) => usableResource(current.state, thing)?.kind === recipe?.makes.kind)
    : undefined;
  const sources = held.filter((entity) => entity !== into);
  const kept = new Set<string>(
    sources.flatMap(({ objectId }) =>
      visitorItemById(policy, objectId)?.protected ? objectId : [],
    ),
  );
  return { sources, into, kept };
}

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
    const denial = visitorTargetDenial(policy, state, spaceId, id as ObjectId, {
      personaId,
      senses,
    });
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
      const theirs = consentDenial(policy, state, visitor, [action.objectId], action.withObjectId);
      if (theirs) return theirs;
      const joined = joinAmounts(world, state, {
        fromObjectId: action.objectId,
        toObjectId: action.withObjectId,
      });
      if (!joined.ok) return ruled(joined);
      const actor = visitor.resident
        ? characterHolder(personaId as string as ObjectId)
        : personaHolder(personaId);
      const owner = ownerOf(state, world.ownership, action.objectId)?.owner;
      const gives =
        holding.has(action.objectId) || (owner && owns(state, world.ownership, owner, actor));
      return carried(
        amountDecision(current, {
          personaId,
          ...(gives && { giverKind: actor.kind }),
          changes: [joined.change],
        }),
      );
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
      const theirs = consentDenial(policy, state, visitor, [action.objectId], recipient);
      if (theirs) return theirs;
      const give = { kind: "give", objectId: part.objectId, recipient } as const;
      return amountDecision(current, { personaId, changes: part.changes }, [give]);
    }
    case "amount-make": {
      const recipe = world.amounts.recipes?.find(({ id }) => id === action.recipeId);
      const { sources, into, kept } = makings(policy, current, visitor, recipe);
      const theirs = ({ objectId }: WorldEntity) =>
        consentDenial(policy, state, visitor, [objectId]);
      const isKept = ({ objectId }: WorldEntity) => kept.has(objectId);
      const making = (from: readonly WorldEntity[], spared = kept) =>
        makeAmount(world, state, {
          actorId: personaId,
          recipeId: action.recipeId,
          times: action.times,
          // What is protected goes last, and never wholly.
          sources: [...from.filter((source) => !isKept(source)), ...from.filter(isKept)],
          into,
          kept: spared,
        });
      const made = making(sources.filter((source) => !theirs(source)));
      if (!made.ok) {
        // It could be made with what is another's: say so, rather than that there is too little.
        const owned = sources.find(theirs);
        if (owned && making(sources).ok) return theirs(owned)!;
        // Or that only what must be kept is left to make it with.
        return making(sources, new Set()).ok
          ? refuse("sealed", "That condition is final.")
          : ruled(made);
      }
      const { change } = made;
      const decision = amountDecision(current, { personaId, changes: [change] });
      const id = change.type === "amount.made" ? change.payload.made.objectId : undefined;
      if (id === undefined || state.entities.some(({ objectId }) => objectId === id))
        return decision;
      // A new thing is its maker's.
      const maker = { kind: "persona", personaId } as const;
      const pass = passTo(decision.state, world.ownership, id, maker, "made");
      return amountDecision(current, { personaId, changes: [change], passes: [pass] });
    }
  }
}

/** An act on an amount before the visitor has said how much. */
export type VisitorAmountAsk =
  | { readonly kind: "amount-divide"; readonly objectId: string }
  | { readonly kind: "amount-give"; readonly objectId: string; readonly to: string }
  | { readonly kind: "amount-make"; readonly recipeId: string };

/**
 * The most a visitor may ask for in one act, 0 when not even one. One decision says whether the act is
 * open and the rest is arithmetic, so it costs the same whatever the count.
 */
export function mostVisitorAmount(
  world: WorldBehaviorPolicy,
  policy: InstalledMap,
  current: MobilityState,
  visitor: Asker,
  ask: VisitorAmountAsk,
): number {
  const one = ask.kind === "amount-make" ? { ...ask, times: 1 } : { ...ask, quantity: 1 };
  if (!decideVisitorAmount(world, policy, current, visitor, one).ok) return 0;
  if (ask.kind === "amount-make") {
    const recipe = world.amounts!.recipes!.find(({ id }) => id === ask.recipeId)!;
    const { sources, into, kept } = makings(policy, current, visitor, recipe);
    return mostTimes(recipe, sources, into, kept);
  }
  const entity = current.state.entities.find(({ objectId }) => objectId === ask.objectId)!;
  if (ask.kind === "amount-give") return divisibleAmount(entity)!.quantity;
  return visitorInventory(current.possessions, visitor.personaId).includes(entity.objectId)
    ? mostApart(policy, current, visitor.personaId, entity)
    : divisibleAmount(entity)!.quantity - 1;
}

declare module "../family.js" {
  interface VisitorFamilies {
    amounts: true;
  }
}

export const amountsFamily: VisitorFamily<"amounts"> = {
  id: "amounts",
  lengths: {
    "amount-clash": 10_000,
    "amount-divide": 10_000,
    "amount-join": 10_000,
    "amount-single": 10_000,
    "amount-give": 10_000,
    // As long as making a thing in the commons.
    "amount-make": 600_000,
  },
  world: amountActs,
};
