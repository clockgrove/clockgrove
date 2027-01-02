import { DEFAULT_DEED_POLICY } from "@clockgrove/contracts";
import type { WorldBehaviorPack, WorldBehaviorPolicy, WorldState } from "@clockgrove/domain";
import { holdsDeed, type RegardInput, regardFor } from "../cognition/regard.js";
import { DEFAULT_RELATIONSHIP_POLICY } from "../cognition/relationships.js";
import { effectiveCognition } from "../systems/utility/score.js";
import { isAsh } from "../visitor/ash.js";
import { saleQuantity } from "./delivery-reserve.js";
import { active, availableForExchange } from "./things.js";

type Shops = NonNullable<WorldBehaviorPolicy["shops"]>;

type Terms = Shops["listings"][number] | NonNullable<Shops["playerOffers"]>[number];
type Evidence = Pick<RegardInput, "beliefs" | "relationships" | "deeds" | "policy">;
const privateEvidence = Symbol("deal evidence");
type Policy = Pick<WorldBehaviorPolicy, "shops"> & {
  readonly [privateEvidence]?: (holder: string) => Evidence;
};

/** A command or look's private snapshot. Never install evidence in a pack or a world fact. */
// package-export
export function withDealEvidence<T extends Pick<WorldBehaviorPolicy, "shops">>(
  policy: T,
  evidence: Evidence,
): T {
  const beliefs = Map.groupBy(evidence.beliefs, (b) => b.provenance.ownerActorId);
  const ties = Map.groupBy(evidence.relationships, (r) => r.fromActorId);
  return {
    ...policy,
    [privateEvidence]: (holder: string) => ({
      policy: evidence.policy,
      deeds: evidence.deeds,
      beliefs: beliefs.get(holder) ?? [],
      relationships: ties.get(holder) ?? [],
    }),
  };
}

/** Keep the command's private evidence out of the pinned manifest in routine captures. */
export function withoutDealEvidence(pack: WorldBehaviorPack): WorldBehaviorPack {
  if (!(privateEvidence in pack.policy)) return pack;
  const { [privateEvidence]: _, ...policy } = pack.policy;
  return { ...pack, policy };
}

export function dealRegard(policy: Policy, state: WorldState, holderId: string, personId: string) {
  const evidence = policy[privateEvidence]?.(holderId);
  return regardFor({
    holderId,
    personId,
    at: Number(state.simulationTime),
    policy: evidence?.policy ?? DEFAULT_RELATIONSHIP_POLICY,
    deeds: evidence?.deeds ?? DEFAULT_DEED_POLICY,
    relationships: evidence?.relationships ?? [],
    beliefs: Array.from(evidence?.beliefs ?? []).filter((b) => holdsDeed(b, holderId)),
  });
}
function bandFor(policy: Policy, state: WorldState, holderId: string, personId: string) {
  const bands = policy.shops?.trustTerms;
  if (!bands?.length) return;
  const regard = dealRegard(policy, state, holderId, personId);
  const band = bands.findLast((row) => row.from <= regard.trust);
  if (!band) return;
  const reason =
    regard.wrongs.length && regard.distrust > 0
      ? "I am wary because of what I believe you did to me."
      : regard.kindnesses.length && !regard.wrongs.length
        ? "I remember what you did for me."
        : "These terms depend on how much I trust you.";
  return { band, reason };
}

// package-export
export function dealRefused(policy: Policy, state: WorldState, holderId: string, personId: string) {
  const match = bandFor(policy, state, holderId, personId);
  return !!match && "refuse" in match.band;
}

// package-export
export function personalAmount(
  policy: Policy,
  state: WorldState,
  terms: Terms,
  personId: string,
  base = shopAmount(state, terms),
) {
  const match =
    "equalTerms" in terms && terms.equalTerms
      ? undefined
      : bandFor(policy, state, terms.actorId, personId);
  if (!match) return { amount: base, reason: "" };
  const { band, reason } = match;
  if ("refuse" in band) return { amount: undefined, reason: "I won't deal with you. " + reason };
  const delta = band["stockId" in terms ? "price" : terms.purpose] ?? 0;
  return { amount: Math.max(1, base + delta), reason: delta ? reason : "" };
}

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
export function shopPrice(policy: Policy, state: WorldState, stockId: string, personId?: string) {
  const quote = standingPrice(policy, state, stockId);
  if (!quote || !personId || !policy.shops?.trustTerms?.length) return quote;
  const listing = policy.shops.listings.find((row) => row.stockId === stockId)!;
  const { amount, reason } = personalAmount(policy, state, listing, personId, quote.unitPrice);
  if (amount === undefined) return;
  return reason ? { ...quote, unitPrice: amount, reason: quote.reason + " " + reason } : quote;
}

function standingPrice(policy: Policy, state: WorldState, stockId: string) {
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
