import type { WorldBehaviorPolicy, WorldEntity, WorldState } from "@clockgrove/domain";
import { resourceSenses } from "../../perception/resolver.js";
import { sensesOf, visitorsOf } from "../../visitor/bodies.js";
import { visitorDark } from "../../visitor/light.js";
import { residentUses } from "../../visitor/witnesses.js";
import { carriedStore } from "../../world/held-trades.js";
import type { WorldKernelInput } from "../../world/input.js";
import { shopPrice } from "../../world/prices.js";
import { standingStall } from "../../world/stalls.js";

/** Only installed data, without runtime guard callbacks. */
export type ShopView = Partial<Pick<NonNullable<WorldKernelInput["search"]>, "map" | "perception">>;

/** A price can be read only now, in full sight. Remembered targets don't give quotes. */
export function offersHere(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  actor: WorldEntity,
  byId: ReadonlyMap<string, WorldEntity>,
  perceived: (target: WorldEntity) => boolean,
  position: readonly bigint[],
  view: ShopView | undefined,
) {
  const shops = policy.shops;
  const offers: { stock: WorldEntity; unitPrice: number; payeeId: string; tills: string[] }[] = [];
  const map = view?.map;
  if (
    !shops ||
    (map &&
      (!residentUses(map, actor, "sight") ||
        visitorDark(map, actor.spaceId, state, sensesOf(visitorsOf(state), undefined))))
  )
    return offers;
  const declaration = view?.perception ?? policy.resourcePerception;
  const sight =
    declaration &&
    resourceSenses(state, actor, position, {
      actors: declaration.actors,
      policy: declaration.policy,
      modalities: ["sight"],
    });
  const visible = (target: WorldEntity) => perceived(target) && (!sight || sight(target));
  for (const { stockId, actorId, tillId } of shops.listings) {
    const seller = byId.get(actorId);
    const stock = byId.get(stockId);
    if (
      !seller ||
      seller.objectId === actor.objectId ||
      !stock ||
      !visible(seller) ||
      !visible(stock)
    )
      continue;
    const quote = shopPrice(policy, state, stockId, actor.objectId);
    if (!quote?.available) continue;
    const tills = tillId ? [tillId] : [];
    if (!tillId) {
      const held = carriedStore(
        state,
        { kind: "character", objectId: seller.objectId },
        shops.money,
      );
      if (held) tills.push(held.objectId);
      for (const { owner, objectId } of policy.ownership?.belongings ?? [])
        if (
          owner?.kind === "character" &&
          owner.objectId === actorId &&
          byId.get(objectId)?.resource?.kind === shops.money &&
          objectId !== held?.objectId
        )
          tills.push(objectId);
    }
    offers.push({ stock, unitPrice: quote.unitPrice, payeeId: actorId, tills });
  }
  for (const stall of state.stalls ?? []) {
    const stock = byId.get(stall.stockId);
    if (
      stall.spaceId === actor.spaceId &&
      stock &&
      visible(stock) &&
      standingStall(state, policy.ownership, stall)
    )
      offers.push({
        stock,
        unitPrice: stall.unitPrice,
        payeeId: stall.personaId,
        tills: [stall.tillId],
      });
  }
  return offers.sort(
    (a, b) => a.unitPrice - b.unitPrice || (a.stock.objectId < b.stock.objectId ? -1 : 1),
  );
}
