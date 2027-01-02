import {
  findEntity,
  type Holder,
  handedOver,
  isTradeAmount,
  type TradeSide,
  type WorldBehaviorPolicy,
  type WorldState,
  withInside,
} from "@clockgrove/domain";
import { isAsh } from "../visitor/ash.js";
import { availableForExchange, heldBy } from "./things.js";

type Market = Pick<WorldBehaviorPolicy, "shops">;

/** A named thing is indivisible. Its contents cannot also cover a debt by kind. */
function reservedStock(policy: Market, state: WorldState, actorId: string) {
  const reserved = new Map<string, number>();
  const owed = new Map<string, number>();
  for (const { debtor, acceptedAt, give, remaining } of state.deliveries ?? []) {
    if (acceptedAt === undefined || debtor.kind !== "character" || debtor.objectId !== actorId)
      continue;
    if ("objectId" in give) {
      for (const id of withInside(state, give.objectId)) reserved.set(id, Infinity);
    } else owed.set(give.kind, (owed.get(give.kind) ?? 0) + remaining);
  }
  if (!owed.size) return reserved;

  const listed = new Set(
    policy.shops?.listings.filter((row) => row.actorId === actorId).map((row) => row.stockId),
  );
  // Entity order is canonical. Count a listed pile carried by the seller only once.
  for (const thing of state.entities) {
    const { objectId, resource, heldBy: hand } = thing;
    if (!resource || !owed.has(resource.kind) || reserved.has(objectId)) continue;
    if (!availableForExchange(thing) || isAsh(state, objectId)) continue;
    if (
      hand
        ? hand.kind !== "character" || hand.objectId !== actorId
        : !listed.has(objectId) && !heldBy(state, objectId, actorId)
    )
      continue;
    const left = owed.get(resource.kind)!;
    const units = Math.min(left, resource.quantity);
    if (units) reserved.set(objectId, units);
    if (units < left) owed.set(resource.kind, left - units);
    else owed.delete(resource.kind);
    if (!owed.size) break;
  }
  return reserved;
}

export function saleQuantity(
  policy: Market,
  state: WorldState,
  actorId: string,
  id: string,
  quantity: number,
) {
  if (!state.deliveries) return quantity;
  return Math.max(0, quantity - (reservedStock(policy, state, actorId).get(id) ?? 0));
}

export function spendsDelivery(
  policy: Market,
  state: WorldState,
  who: Holder,
  side: TradeSide,
  into?: string,
) {
  if (!state.deliveries || who.kind !== "character") return false;
  const reserved = reservedStock(policy, state, who.objectId);
  if (!reserved.size) return false;
  if (isTradeAmount(side)) {
    const stock = findEntity(state.entities, side.objectId)?.resource?.quantity ?? 0;
    if (reserved.has(side.objectId) && side.quantity > stock - reserved.get(side.objectId)!)
      return true;
  }
  return handedOver(state, side, into).some(
    (id) => (!isTradeAmount(side) || id !== side.objectId) && reserved.has(id),
  );
}
