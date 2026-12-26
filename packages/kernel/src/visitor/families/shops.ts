import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  amountKind,
  changeAmounts,
  DomainValidationError,
  hasCharacter,
  MAX_STALLS,
  ownerOf,
  type StallFact,
  sameOwner,
  type WorldBehaviorPolicy,
  type WorldState,
  withheldFrom,
} from "@clockgrove/domain";
import { passAmountPath } from "../../world/amount-rules.js";
import { active } from "../../world/things.js";
import { transferAvailablePath, transferBatchPath } from "../../world/transfers.js";
import { canCarry } from "../amounts.js";
import type { VisitorFamily } from "../family.js";
import type { InstalledMap, MobilityState } from "../possessions.js";

declare module "../family.js" {
  interface VisitorFamilies {
    shops: true;
  }
}

export type StallAction =
  | { kind: "stall-post"; stockId: string; tillId: string; unitPrice: number }
  | { kind: "stall-withdraw" }
  | { kind: "stall-buy"; stockId: string; purseId: string; receiveId: string; unitPrice: number };

type Stall = NonNullable<WorldState["stalls"]>[number];

function pile(state: WorldState, id: string, space: string) {
  const thing = state.entities.find((row) => row.objectId === id);
  return thing &&
    active(thing) &&
    !hasCharacter(thing) &&
    thing.spaceId === space &&
    !thing.containment?.containerId &&
    !state.ecology?.plants.some((row) => row.objectId === id) &&
    thing.resource
    ? thing
    : undefined;
}

/** Departing drops everything in hand. A stall stands on the owner's own loose piles. */
export function standingStall(
  state: WorldState,
  policy: WorldBehaviorPolicy["ownership"],
  row: Stall,
) {
  const owner = { kind: "persona", personaId: row.personaId as WorldPersonaId } as const;
  return [row.stockId, row.tillId].every((id) => {
    const thing = pile(state, id, row.spaceId);
    if (!thing || thing.heldBy) return false;
    const found = ownerOf(state, policy, id);
    return (
      found?.on === id &&
      sameOwner(found.owner, owner) &&
      (id === row.stockId
        ? thing.resource?.kind === row.kind && thing.resource.quantity > 0
        : thing.resource?.kind === row.money)
    );
  });
}

function legs({ stall, purseId, receiveId }: Extract<StallFact, { action: "stall-buy" }>) {
  const move = (from: string, to: string, kind: Stall["kind"], quantity: number) => ({
    fromObjectId: from as ObjectId,
    toObjectId: to as ObjectId,
    kind,
    quantity,
  });
  return [
    move(purseId, stall.tillId, stall.money, stall.unitPrice),
    move(stall.stockId, receiveId, stall.kind, 1),
  ];
}

export function applyStallFact(state: WorldState, fact: StallFact): WorldState {
  const { stalls = [], ...rest } = state;
  const without = (who: string) => stalls.filter((row) => row.personaId !== who);
  if (fact.action === "stall-post") {
    const other = without(fact.stall.personaId).filter((row) => row.stockId !== fact.stall.stockId);
    return { ...state, stalls: [...other, fact.stall] };
  }
  if (fact.action === "stall-buy") {
    const { stall } = fact;
    if (
      !stalls.some(
        (row) =>
          row.personaId === stall.personaId &&
          row.stockId === stall.stockId &&
          row.unitPrice === stall.unitPrice &&
          row.tillId === stall.tillId &&
          row.kind === stall.kind &&
          row.money === stall.money &&
          row.spaceId === stall.spaceId,
      ) ||
      fact.buyerId === stall.personaId
    )
      throw new DomainValidationError("stall", "no matching terms");
    const after = legs(fact).reduce(
      (at, payload) => changeAmounts(at, { type: "resource.transferred", payload }),
      state,
    );
    if (after.entities.find((row) => row.objectId === stall.stockId)?.resource?.quantity)
      return after;
    return applyStallFact(after, { action: "stall-withdraw", personaId: stall.personaId });
  }
  const kept = without(fact.personaId);
  if (kept.length === stalls.length) throw new DomainValidationError("stall", "no posting");
  return kept.length ? { ...rest, stalls: kept } : rest;
}

export function decideStall(
  policy: WorldBehaviorPolicy,
  map: InstalledMap,
  current: MobilityState,
  { personaId, spaceId }: { personaId: WorldPersonaId; spaceId: SpaceId },
  action: StallAction,
) {
  const { state } = current;
  const { shops } = policy;
  const rows = state.stalls ?? [];
  const refuse = (reason: string) => ({ ok: false, code: "stall-unavailable", reason }) as const;
  const accept = (fact: StallFact) =>
    ({ ok: true, fact, state: applyStallFact(state, fact) }) as const;
  if (!shops) return refuse("There are no shops here.");
  const mine = rows.find((row) => row.personaId === personaId);
  if (action.kind === "stall-withdraw")
    return mine ? accept({ action: action.kind, personaId }) : refuse("You have no stall.");
  const { stockId, unitPrice } = action;
  if (!Number.isSafeInteger(unitPrice) || unitPrice < 1)
    return refuse("Choose a positive whole price.");
  if (action.kind === "stall-post") {
    const kind = pile(state, stockId, spaceId)?.resource?.kind;
    if (
      !kind ||
      kind === shops.money ||
      !amountKind(policy, kind)?.splits ||
      shops.listings.some((row) => row.stockId === stockId)
    )
      return refuse("Choose a divisible pile of goods.");
    const stall = {
      personaId,
      spaceId,
      stockId,
      tillId: action.tillId,
      kind,
      money: shops.money,
      unitPrice,
    };
    if (!standingStall(state, policy.ownership, stall))
      return refuse("Put down your own stock and till here.");
    if (!mine && rows.length >= MAX_STALLS && !rows.some((row) => row.stockId === stockId))
      return refuse("No room for another stall.");
    return accept({ action: action.kind, stall });
  }
  const stall = rows.find((row) => row.stockId === stockId);
  if (
    !stall ||
    stall.personaId === personaId ||
    stall.spaceId !== spaceId ||
    stall.money !== shops.money ||
    stall.unitPrice !== unitPrice ||
    !standingStall(state, policy.ownership, stall)
  )
    return refuse("Those terms are no longer available.");
  const { purseId, receiveId } = action;
  for (const id of [purseId, receiveId]) {
    const held = pile(state, id, spaceId)?.heldBy;
    if (
      held?.kind !== "persona" ||
      held.personaId !== personaId ||
      withheldFrom(state, policy.ownership, id, held)
    )
      return refuse("Use a purse and receiving pile in your hands that you may use.");
  }
  const fact = { action: action.kind, stall, buyerId: personaId, purseId, receiveId } as const;
  for (const move of legs(fact)) {
    const transfer = { schemaVersion: 1 as const, ...move };
    if (
      transferAvailablePath(state, transfer) ||
      transferBatchPath(state, transfer) ||
      passAmountPath(
        policy,
        state,
        { from: move.fromObjectId, to: move.toObjectId, quantity: move.quantity },
        { from: "from", to: "to", quantity: "quantity" },
      )
    )
      return refuse("The goods or payment cannot be transferred.");
  }
  const decision = accept(fact);
  return canCarry(map, { ...current, state: decision.state }, personaId)
    ? decision
    : refuse("You cannot carry that much.");
}

export const shopsFamily: VisitorFamily<"shops"> = {
  id: "shops",
  // Same minute as posting, accepting or withdrawing a trade.
  lengths: { "stall-post": 60_000, "stall-buy": 60_000, "stall-withdraw": 60_000 },
};
