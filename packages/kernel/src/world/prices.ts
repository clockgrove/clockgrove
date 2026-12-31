import type { WorldBehaviorPolicy, WorldState } from "@clockgrove/domain";
import { effectiveCognition } from "../systems/utility/score.js";
import { isAsh } from "../visitor/ash.js";
import { saleQuantity } from "./delivery-reserve.js";
import { active, availableForExchange } from "./things.js";

type Shops = NonNullable<WorldBehaviorPolicy["shops"]>;

// package-export
export function shopAmount(
  state: WorldState,
  terms:
    | Shops["listings"][number]
    | Pick<NonNullable<Shops["stallFees"]>[number], "amount" | "bySetting">,
) {
  const table = terms.bySetting;
  if (table) {
    const option = state.commons?.settings.find((row) => row.settingId === table.settingId);
    if (option && Object.hasOwn(table.amounts, option.optionId))
      return table.amounts[option.optionId]!;
  }
  return "unitPrice" in terms ? terms.unitPrice : terms.amount;
}

/** The seller's standing terms, recomputed from the same snapshot that a payment checks. */
// package-export
export function shopPrice(
  policy: Pick<WorldBehaviorPolicy, "shops">,
  state: WorldState,
  stockId: string,
) {
  const listing = policy.shops?.listings.find((row) => row.stockId === stockId);
  if (!listing || isAsh(state, stockId)) return undefined;
  const { actorId, pricing } = listing;
  const unitPrice = shopAmount(state, listing);
  const seller = state.entities.find((row) => row.objectId === actorId);
  const stock = state.entities.find((row) => row.objectId === stockId);
  if (!seller || !active(seller) || !stock?.resource || !availableForExchange(stock))
    return undefined;
  const terms = {
    actorId,
    stockId,
    available: saleQuantity(policy, state, actorId, stockId, stock.resource.quantity),
    unitPrice,
  };
  if (!pricing) return { ...terms, reason: "That is my posted price." };
  const input = state.entities.find((row) => row.objectId === pricing.inputId);
  if (!input?.resource || isAsh(state, pricing.inputId) || !active(input)) return undefined;
  const scarce = input.resource.quantity <= pricing.lowAt;
  const belief = effectiveCognition(state, seller, state.simulationTime, undefined).find(
    (entry) =>
      entry.kind === "belief" &&
      entry.ref === pricing.beliefRef &&
      entry.targetObjectId === pricing.inputId &&
      entry.value > 0,
  );
  const cost = scarce ? pricing.replacementCost : 0;
  const premium = scarce && belief ? pricing.premium : 0;
  return {
    ...terms,
    unitPrice: unitPrice + cost + premium,
    cost,
    premium,
    ...(premium && belief ? { beliefRef: belief.ref } : {}),
    reason: premium
      ? pricing.reason
      : scarce
        ? "I have to pay more to replace my supplies."
        : "I have enough supplies at the usual price.",
  };
}
