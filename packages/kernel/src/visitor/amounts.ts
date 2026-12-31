// package-export: *

import type { ObjectId, WorldPersonaId } from "@clockgrove/contracts";
import {
  type AmountChange,
  type AmountKind,
  type AmountLoss,
  type AmountsPolicy,
  amountInWords,
  amountKind,
  applyOwnershipPass,
  changeAmounts,
  characterHolder,
  countInWords,
  createWorldState,
  DomainValidationError,
  personaHolder,
  settleDelivery,
  type VisitorAmountFact,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
  withEntities,
} from "@clockgrove/domain";
import { divideAmount } from "../world/amount-rules.js";
import { isAsh } from "./ash.js";
import { canCount } from "./body-senses.js";
import { withDamage } from "./damage-matter.js";
import { visitorDark } from "./light.js";
import { type CarryingMap, carryingFor, STRENGTH_GRAMS } from "./loads.js";
import type { ObjectUse, VisitorMap } from "./map.js";
import {
  ceilingOf,
  type InstalledMap,
  type MobilityAction,
  type MobilityState,
  visitorInventory,
} from "./possessions.js";
import { type Here, visitorTargetDenial } from "./reach.js";
import { visitorItem, visitorItemById } from "./things.js";

/** How many of a kind there look to be, for the end of a thing's description. */
export function describeAmount(
  policy: Pick<VisitorMap, "amounts">,
  { made, resource, individual }: WorldEntity,
): string {
  const kind = amountKind(policy, resource?.kind);
  // One alone is a thing like any other; an amount an act made says how many in its own words.
  if (kind === undefined || individual !== undefined) return "";
  return made ? "" : ` ${amountInWords(kind, resource!.quantity)}`;
}

/** What an act divided off or made, named by how many it is only to a visitor who `counts` them. */
function heapItem(
  kind: AmountKind,
  entity: WorldEntity,
  counts: boolean,
): VisitorMap["entities"][number] {
  const { objectId, individual } = entity;
  const count = entity.resource!.quantity;
  const uses = kind.uses && { targetUses: kind.uses, visitorUses: kind.uses };
  const named = individual !== undefined && individual.name !== kind.one;
  if (!counts)
    return {
      id: objectId,
      // One apart without a name of its own is called as any number of them are.
      name: named ? individual.name : kind.many,
      ...(named && { proper: true }),
      description: kind.description ?? `Some ${kind.many}.`,
      ...uses,
    };
  if (individual !== undefined)
    return {
      id: objectId,
      name: individual.name,
      ...(named && { proper: true }),
      description: [kind.description, `One ${kind.one}, apart from the others.`]
        .filter(Boolean)
        .join(" "),
      ...uses,
    };
  return {
    id: objectId,
    name: count === 1 ? kind.one : kind.many,
    article: countInWords(count),
    description: [kind.description, amountInWords(kind, count)].filter(Boolean).join(" "),
    ...uses,
  };
}

type SeenMaps = { lit?: CarryingMap; dark?: CarryingMap };
const heapMaps = new WeakMap<readonly WorldEntity[], WeakMap<VisitorMap, SeenMaps>>();

/**
 * The visitor map with the world's kinds that come in amounts, and what acts divided off or made
 * named in words beside the pack's own things, so a visitor sees, carries, hides, puts down and gives
 * it as they do any other thing. Their names say how many there are only in the light, to a visitor
 * whose body can count them: in the dark a name may be of a thing nobody there has touched.
 */
export function withAmounts(
  policy: CarryingMap,
  amounts: AmountsPolicy | undefined,
  { entities }: Pick<WorldState, "entities">,
  lit = true,
): CarryingMap {
  if (amounts === undefined) return withDamage(policy, { entities });
  // One map per state and pack, so what is indexed of it is found again by the same act or look.
  const maps = heapMaps.get(entities) ?? new WeakMap<VisitorMap, SeenMaps>();
  heapMaps.set(entities, maps);
  const seen = maps.get(policy) ?? {};
  maps.set(policy, seen);
  const light = lit ? "lit" : "dark";
  const known = seen[light];
  if (known) return known;
  const heaps = entities.flatMap((entity) => {
    const kind = entity.made ? amountKind({ amounts }, entity.resource?.kind) : undefined;
    return kind ? [heapItem(kind, entity, lit && canCount(policy, entity, lit))] : [];
  });
  const map = withDamage({ ...policy, amounts, ...(heaps.length > 0 && { heaps }) }, { entities });
  seen[light] = map;
  return map;
}

/**
 * What a use takes from an amount: one unit is consumed, the last one too, and a strike or a pry takes
 * what a blow does. A blow takes nothing from one alone, which is marked, broken or killed; the last
 * that acts for itself is lost only by dying; and opening takes nothing.
 */
export function useTakes(
  policy: Pick<VisitorMap, "amounts">,
  use: ObjectUse,
  { resource, individual, actor: needs }: WorldEntity,
): AmountLoss | undefined {
  const kind = amountKind(policy, resource?.kind);
  if (use === "open" || kind === undefined) return undefined;
  const count = resource!.quantity;
  if (use === "consume" && count === 1 && !needs) return { kind: kind.kind, quantity: 1 };
  if (individual !== undefined || count < 2) return undefined;
  const each = use === "consume" ? 1 : (kind.lostPerBlow ?? 1);
  return { kind: kind.kind, quantity: Math.min(each, count - 1) };
}

/** Whether `lost` is all there is of an amount, which is then consumed and not only fewer. */
export function takesLast({ resource }: WorldEntity, lost: AmountLoss): boolean {
  return resource?.quantity === lost.quantity;
}

/** What `personaId` holds of `kind` in their hands, most first; no individual, nor what is consumed. */
export function heldAmounts(
  { state, possessions }: MobilityState,
  personaId: string,
  kind?: string,
): readonly WorldEntity[] {
  const held = new Set<string>(
    possessions.flatMap(({ objectId, holder }) =>
      holder.kind === "persona" && holder.personaId === personaId ? [objectId] : [],
    ),
  );
  return state.entities
    .filter(
      ({ objectId, resource, individual, useCondition }) =>
        held.has(objectId) &&
        !isAsh(state, objectId) &&
        resource !== undefined &&
        !useCondition?.consumed &&
        individual === undefined &&
        (kind === undefined || resource.kind === kind),
    )
    .sort(
      (a, b) => b.resource!.quantity - a.resource!.quantity || (a.objectId < b.objectId ? -1 : 1),
    );
}

/**
 * The handle a visitor counts a held amount under, as looking closely at it would: none for one they
 * cannot tell from its group or have not found, or that no sense of theirs counts.
 */
export function countedHandle(
  policy: VisitorMap,
  state: WorldState,
  visitor: Here,
  thing: WorldEntity,
): ObjectId | undefined {
  const { spaceId, senses } = visitor;
  const item = visitorItemById(policy, thing.objectId);
  if (!item || visitorTargetDenial(policy, state, spaceId, thing.objectId, visitor)) return;
  const lit = !visitorDark(policy, spaceId, state, senses);
  return canCount(policy, thing, lit) ? visitorItem(policy, visitor, item, lit)?.id : undefined;
}

/** Under which handle a visitor counts a thing they hold, if they can. */
type Counts = (thing: WorldEntity) => ObjectId | undefined;
const byItself: Counts = ({ objectId }) => objectId;

/** What a visitor knows to the unit: the amounts in their own hands that they can count. */
export function countedAmounts(
  policy: Pick<VisitorMap, "amounts">,
  current: MobilityState,
  personaId: WorldPersonaId,
  counts: Counts = byItself,
): readonly { readonly id: ObjectId; readonly count: number; readonly unit: string }[] {
  return heldAmounts(current, personaId).flatMap((thing) => {
    const kind = amountKind(policy, thing.resource!.kind);
    const id = kind && counts(thing);
    const count = thing.resource!.quantity;
    return id ? [{ id, count, unit: count === 1 ? kind.one : kind.many }] : [];
  });
}

/** What a visitor has enough of in their hands to make once, by the amounts they can count. */
export function makeableFrom(
  { amounts }: Pick<VisitorMap, "amounts">,
  current: MobilityState,
  personaId: WorldPersonaId,
  counts: Counts = byItself,
): readonly { readonly id: string; readonly name: string }[] {
  const recipes = amounts?.recipes ?? [];
  if (recipes.length === 0) return [];
  const held = new Map<string, number>();
  for (const { resource } of heldAmounts(current, personaId).filter(
    (thing) => counts(thing) !== undefined,
  ))
    held.set(resource!.kind, (held.get(resource!.kind) ?? 0) + resource!.quantity);
  return recipes
    .filter(({ uses }) => uses.every(({ kind, quantity }) => (held.get(kind) ?? 0) >= quantity))
    .map(({ id, name }) => ({ id, name }));
}

/** Splitting or passing a physical part preserves even a burned pile's count. */
export function divisibleAmount(thing: WorldEntity) {
  return thing.resource;
}

/** What moved in or out of a visitor's hands beside a change of amounts. */
export type HandMove = Extract<MobilityAction, { kind: "pickup" | "give" }>;

export type VisitorAmountDecision =
  | {
      readonly ok: true;
      readonly fact: VisitorAmountFact;
      readonly state: WorldState;
      /** Held things that nothing is left of: they are let go before the change. */
      readonly spent: readonly ObjectId[];
      /** Whose hands things are in after it. */
      readonly hands: readonly HandMove[];
    }
  | { readonly ok: false; readonly code: string; readonly reason: string };

/** Applies a recorded change of amounts by a visitor; revision and time stay as they were. */
export function applyVisitorAmountFact(state: WorldState, fact: VisitorAmountFact): WorldState {
  const { tradeId, passes = [], clash } = fact;
  if (clash) {
    for (const { objectId, kind, quantity, outcome, after } of [clash.left, clash.right]) {
      const group = state.entities.find((e) => e.objectId === objectId);
      if (
        !group?.resource ||
        group.spaceId !== clash.spaceId ||
        group.individual ||
        group.resource.quantity < quantity ||
        (group.resource.quantity === quantity) !== (outcome === "wipeout") ||
        (group.actor && outcome === "wipeout")
      )
        throw new DomainValidationError(
          "fact.clash",
          "expected a group and valid loss at the clash",
        );
      if (outcome !== "wipeout")
        state = {
          ...state,
          entities: withEntities(state.entities, [
            [group.objectId, { ...group, resource: { ...group.resource, battle: after } }],
          ]),
        };
      state = changeAmounts(state, {
        type: "amount.settled",
        payload: {
          objectId: group.objectId,
          kind,
          quantity,
          change: "use",
          short: 0,
          ...(group.burning && outcome === "wipeout" && { extinguish: true as const }),
        },
      });
    }
  }
  const changed = fact.changes.reduce((at, change) => changeAmounts(at, change), state);
  const next = passes.reduce(applyOwnershipPass, changed);
  const [first] = fact.changes;
  if (next.deliveries && fact.giverKind && !tradeId && first?.type === "amount.joined") {
    const { toObjectId, kind, quantity } = first.payload;
    return createWorldState(
      settleDelivery(next, {
        from:
          fact.giverKind === "character"
            ? characterHolder(fact.personaId as ObjectId)
            : personaHolder(fact.personaId as WorldPersonaId),
        to: { storeId: toObjectId },
        amount: { kind, quantity },
      }),
    );
  }
  if (tradeId === undefined) return createWorldState(next);
  // Trades by hand were once recorded so, and replay as they were settled.
  if (!state.trades?.some((open) => open.tradeId === tradeId))
    throw new DomainValidationError("fact.tradeId", "unknown offer");
  return createWorldState({
    ...next,
    trades: state.trades.filter((open) => open.tradeId !== tradeId),
  });
}

/** The decision that makes `changes` and then puts things in `hands`. */
export function amountDecision(
  { state, possessions }: MobilityState,
  fact: Omit<VisitorAmountFact, "action">,
  hands: readonly HandMove[] = [],
): Extract<VisitorAmountDecision, { ok: true }> {
  const recorded = { action: "amounts", ...fact } as const;
  const next = applyVisitorAmountFact(state, recorded);
  const left = new Set(next.entities.map(({ objectId }) => objectId));
  const spent = possessions.flatMap(({ objectId }) =>
    !left.has(objectId) && state.entities.some((entity) => entity.objectId === objectId)
      ? [objectId]
      : [],
  );
  return { ok: true, fact: recorded, state: next, spent, hands };
}

/**
 * What it takes for `quantity` units of `held` to be someone else's: all of it goes as the thing it
 * is, and part of it as a new thing.
 */
export function partFor(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  held: WorldEntity,
  quantity: number,
  nth = 0,
):
  | { readonly ok: true; readonly objectId: ObjectId; readonly changes: readonly AmountChange[] }
  | { readonly ok: false; readonly reason: string } {
  if (held.resource?.quantity === quantity)
    return { ok: true, objectId: held.objectId, changes: [] };
  const part = divideAmount(policy, state, { objectId: held.objectId, quantity }, nth);
  return part.ok
    ? { ok: true, objectId: part.change.payload.objectId, changes: [part.change] }
    : part;
}

/**
 * Whether `changes` would let units go further than the archetype they were in lets it: out of what is
 * fixed in place into what is not, or out of what keeps to its room into what leaves it.
 */
export function loosens(
  policy: Pick<InstalledMap, "mobility">,
  { entities }: WorldState,
  changes: readonly AmountChange[],
): boolean {
  const ceiling = (id: string) => {
    const entity = entities.find(({ objectId }) => objectId === id);
    return entity === undefined ? "anchored" : ceilingOf(policy, entity.archetypeId);
  };
  return changes.some(({ type, payload }) => {
    if (type !== "amount.divided" && type !== "amount.joined") return false;
    const from = ceiling(payload.fromObjectId);
    if (type === "amount.joined")
      return from === "anchored" || (from === "space" && ceiling(payload.toObjectId) === "world");
    const part = ceilingOf(policy, payload.archetypeId);
    // A part of what can be carried can be put down again, so it is not fixed either.
    return (
      (from === "anchored") !== (part === "anchored") || (from === "space" && part === "world")
    );
  });
}

/** Whether `personaId` could carry what they hold once the hands are as `possessions` says. */
export function canCarry(
  policy: CarryingMap,
  { state, possessions }: MobilityState,
  personaId: WorldPersonaId,
): boolean {
  const capacity = carryingFor(policy, state, personaHolder(personaId));
  return (
    !capacity.checked || capacity.load(visitorInventory(possessions, personaId)).band !== "too-much"
  );
}

/**
 * The most units `personaId` can divide off from `held` in their hands, once they can divide off one.
 * What rolls is felt at a quarter of its mass and a part of it is borne whole, so a part may be too
 * much; any other part weighs in the hand what it did in the whole.
 */
export function mostApart(
  policy: CarryingMap,
  { state, possessions }: MobilityState,
  personaId: WorldPersonaId,
  { objectId, resource }: WorldEntity,
): number {
  const rest = resource!.quantity - 1;
  const each = amountKind(policy, resource!.kind)?.mass ?? 0;
  const capacity = carryingFor(policy, state, personaHolder(personaId));
  if (!capacity.checked || each === 0) return rest;
  const load = capacity.load(visitorInventory(possessions, personaId));
  const whole = load.things.find((thing) => thing.objectId === objectId);
  if (!whole?.rolled) return rest;
  const [, heavy] = STRENGTH_GRAMS[load.body.strength];
  const free = Math.floor(heavy - (load.felt - Math.ceil(whole.mass / 4)));
  // The most `n` for which ceil((mass - n * each) / 4) + n * each is no more than `free`.
  return Math.min(rest, Math.floor((4 * free - whole.mass) / (3 * each)));
}

/** Whether taking `quantity` leaves nothing of a thing. A vessel is still there when empty. */
export function usesUp(
  { entities }: Pick<MobilityState["state"], "entities">,
  { objectId, quantity }: { readonly objectId: string; readonly quantity: number },
) {
  const resource = entities.find((entity) => entity.objectId === objectId)?.resource;
  return resource?.quantity === quantity && resource.capacity === undefined;
}
