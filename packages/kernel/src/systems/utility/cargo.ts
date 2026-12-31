import {
  changeAmounts,
  characterHolder,
  type WorkDefinition,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
  withheldFrom,
} from "@clockgrove/domain";
import { withAmounts } from "../../visitor/amounts.js";
import { passAmountPath } from "../../world/amount-rules.js";
import { ordinaryRefusal } from "../../world/containment.js";
import { carriedStore, carries } from "../../world/held-trades.js";
import { availableForExchange, entitiesById } from "../../world/things.js";
import type { ShopView } from "./buying.js";
import type { WorkCommand } from "./work.js";

type Make = Extract<WorkDefinition, { act: "amount.make" }>;
interface Shortage {
  readonly good: string;
  readonly quantity: number;
}
interface SupplyStep {
  readonly target: WorldEntity;
  readonly command?: WorkCommand;
  readonly shortage?: Shortage;
  readonly destination?: string;
}

function missing(
  policy: WorldBehaviorPolicy,
  job: Make,
  piles: readonly WorldEntity[],
): Shortage | undefined {
  const recipe = policy.amounts?.recipes?.find(({ id }) => id === job.recipeId);
  for (const need of recipe?.uses ?? []) {
    let quantity = need.quantity * job.times;
    if (!Number.isSafeInteger(quantity)) return;
    for (const pile of piles) {
      if (pile.resource?.kind === need.kind) quantity -= pile.resource.quantity;
      if (quantity <= 0) break;
    }
    if (quantity > 0) return { good: need.kind, quantity };
  }
  return;
}

function room(pile: WorldEntity): number {
  const amount = pile.resource;
  return amount ? (amount.capacity ?? Number.MAX_SAFE_INTEGER) - amount.quantity : 0;
}

/** Only at the workplace can the maker count what still needs bringing. */
export function supply(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  actor: WorldEntity,
  job: Make,
  sources: ReadonlyMap<string, string>,
  map: ShopView["map"],
): SupplyStep | undefined {
  const byId = entitiesById(state.entities);
  const workplace = byId.get(job.targetObjectId);
  if (!workplace) return;
  const here = workplace.spaceId === actor.spaceId;
  const piles = job.fromObjectIds.flatMap((id) => byId.get(id) ?? []);
  const errand = actor.errand;
  const shortage = here
    ? missing(
        policy,
        job,
        piles.filter((pile) => pile.spaceId === actor.spaceId),
      )
    : errand?.kind === job.kind && errand.good && errand.quantity
      ? { good: errand.good, quantity: errand.quantity }
      : undefined;
  if (!shortage) return;
  const { good: kind, quantity } = shortage;
  const who = characterHolder(actor.objectId);
  const bag = carriedStore(state, who, kind);
  if (!bag?.resource) return;

  function transfer(from: WorldEntity, to: WorldEntity, limit: number): WorkCommand | undefined {
    const fromObjectId = from.objectId;
    const toObjectId = to.objectId;
    let amount = Math.min(limit, from.resource?.quantity ?? 0, room(to));
    if (amount <= 0) return;
    const move = { fromObjectId, toObjectId, kind };
    if (map?.carrying && to === bag) {
      const fits = (units: number) => {
        const next = changeAmounts(state, {
          type: "resource.transferred",
          payload: { ...move, quantity: units },
        });
        return carries({ ...map, ...withAmounts(map, policy.amounts, next) }, next, who);
      };
      if (!fits(amount)) {
        let low = 0;
        let high = amount;
        while (high - low > 1) {
          const middle = low + Math.floor((high - low) / 2);
          if (fits(middle)) low = middle;
          else high = middle;
        }
        amount = low;
      }
    }
    const payload = { schemaVersion: 1, ...move, quantity: amount };
    if (
      !amount ||
      passAmountPath(
        policy,
        state,
        { from: fromObjectId, to: toObjectId, quantity: amount },
        { from: "from", to: "to", quantity: "quantity" },
      ) ||
      ordinaryRefusal(policy, state, "resource.transfer", payload, actor.objectId)
    )
      return;
    return { type: "resource.transfer", payload };
  }

  // For a carried ingredient remember the target load, including any units
  // already counted at the bench. Recheck the bag after interruptions.
  const direct = job.fromObjectIds.includes(bag.objectId);
  const load =
    direct && here ? { good: kind, quantity: quantity + bag.resource.quantity } : shortage;
  const remaining = direct ? load.quantity - bag.resource.quantity : quantity;
  if (remaining <= 0) return { target: workplace, shortage: load };
  if (bag.resource.quantity && !direct) {
    if (!here) return { target: workplace };
    for (const target of piles) {
      if (
        target.spaceId !== actor.spaceId ||
        target.resource?.kind !== kind ||
        target.containment?.containerId ||
        target.heldBy
      )
        continue;
      const command = transfer(bag, target, quantity);
      if (command) return { target, command };
    }
    return;
  }
  if (!room(bag)) return;
  for (const [id, space] of sources) {
    const target = byId.get(id);
    if (!target) continue;
    if (
      target.resource?.kind !== kind ||
      job.fromObjectIds.includes(id) ||
      target.actor ||
      target.heldBy ||
      target.containment?.containerId ||
      !availableForExchange(target) ||
      policy.shops?.listings.some((listing) => listing.stockId === id) ||
      state.stalls?.some((stall) => stall.stockId === id) ||
      state.ecology?.plants.some((plant) => plant.objectId === id) ||
      withheldFrom(state, policy.ownership, id, who)
    )
      continue;
    if (space !== actor.spaceId) return { target, shortage: load, destination: space };
    if (target.spaceId !== space) continue;
    const command = transfer(target, bag, remaining);
    if (command) return { target, command, shortage: load };
  }
  return;
}
