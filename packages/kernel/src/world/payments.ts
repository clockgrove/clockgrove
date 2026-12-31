import type { ObjectId } from "@clockgrove/contracts";
import {
  type ContainmentPayload,
  changeAmounts,
  characterHolder,
  ownerOf,
  sameOwner,
  shopAllowance,
  type WorldBehaviorPolicy,
  type WorldEvent,
  type WorldState,
  withheldFrom,
} from "@clockgrove/domain";
import { thingsScope } from "../scopes.js";
import { sensesOf, visitorsOf } from "../visitor/bodies.js";
import type { InstalledMap } from "../visitor/possessions.js";
import { handlingAudience } from "../visitor/witnesses.js";
import type { WorldActs } from "./acts.js";
import { passAmountPath } from "./amount-rules.js";
import { carries } from "./held-trades.js";
import { dealRefused, personalAmount, shopPrice } from "./prices.js";
import { standingStall } from "./stalls.js";
import { active, availableForExchange, heldBy, samePose } from "./things.js";
import { transferAvailablePath, transferBatchPath } from "./transfers.js";

type Pay = ContainmentPayload<"shop.pay">;
type Paid = Extract<WorldEvent, { type: "shop.paid" }>["payload"];

function payment(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  p: Pay,
  actor: string,
  buyingWork: boolean,
): Paid | string {
  const shops = policy.shops;
  if (!shops || actor !== p.actorId) return "attribution.effectiveActorId";
  const find = (id: string) => state.entities.find((row) => row.objectId === id);
  const payer = find(p.actorId);
  const payee = find(p.payeeId);
  if (!payer || !active(payer) || payer.movement?.status === "active") return "payload.actorId";
  const stall =
    p.purpose === "sale" ? state.stalls?.find((row) => row.stockId === p.stockId) : undefined;
  if (stall) {
    if (
      p.purpose !== "sale" ||
      p.quantity !== 1 ||
      stall.personaId !== p.payeeId ||
      p.actorId === p.payeeId ||
      stall.tillId !== p.tillId ||
      stall.unitPrice !== p.unitPrice ||
      stall.money !== shops.money ||
      stall.spaceId !== payer.spaceId ||
      !standingStall(state, policy.ownership, stall)
    )
      return "payload.stockId";
  } else if (
    !payee ||
    payee === payer ||
    !active(payee) ||
    payee.movement?.status === "active" ||
    payee.spaceId !== payer.spaceId ||
    (!(buyingWork && p.purpose === "sale") &&
      (payee.locationId !== payer.locationId ||
        (payer.locationId === undefined && !samePose(payer, payee))))
  )
    return "payload.payeeId";

  function leg(
    fromObjectId: string,
    toObjectId: string,
    kind: Paid["money"]["kind"],
    quantity: number,
    from: ObjectId,
    to: ObjectId,
    placedId?: string,
  ): Paid["money"] | undefined {
    const move = { schemaVersion: 1 as const, fromObjectId, toObjectId, kind, quantity };
    if (!Number.isSafeInteger(quantity)) return undefined;
    for (const [id, owner] of [
      [fromObjectId, from],
      [toObjectId, to],
    ] as const) {
      const pile = find(id);
      if (
        !pile ||
        !availableForExchange(pile) ||
        pile.spaceId !== payer?.spaceId ||
        pile.actor ||
        state.ecology?.plants.some((row) => row.objectId === id)
      )
        return undefined;
      if (stall && owner === stall.personaId) continue;
      const who = { kind: "character" as const, objectId: owner };
      if (withheldFrom(state, policy.ownership, id, who)) return undefined;
      if (pile.heldBy) {
        if (pile.heldBy.kind !== "character" || pile.heldBy.objectId !== owner) return undefined;
      } else if (
        !heldBy(state, id, owner) &&
        !(
          id === placedId &&
          !pile.containment?.containerId &&
          pile.spaceId === payee?.spaceId &&
          pile.locationId === payee?.locationId &&
          (pile.locationId !== undefined || (payee && samePose(pile, payee)))
        )
      )
        return undefined;
    }
    if (
      transferAvailablePath(state, move) ||
      transferBatchPath(state, move) ||
      passAmountPath(
        policy,
        state,
        { from: fromObjectId, to: toObjectId, quantity },
        { from: "from", to: "to", quantity: "quantity" },
      )
    )
      return undefined;
    return {
      fromObjectId: fromObjectId as ObjectId,
      toObjectId: toObjectId as ObjectId,
      kind,
      quantity,
    };
  }
  const actorId = payer.objectId,
    payeeId = p.payeeId as ObjectId;
  const listing =
    p.purpose === "sale" && !stall
      ? shops.listings.find((row) => row.stockId === p.stockId)
      : undefined;
  const placedTill =
    listing &&
    (listing.tillId === p.tillId ||
      sameOwner(
        ownerOf(state, policy.ownership, p.tillId)?.owner ?? null,
        characterHolder(payeeId),
      ))
      ? p.tillId
      : undefined;
  const total = p.purpose === "sale" ? p.quantity * p.unitPrice : p.quantity;
  const money = leg(p.purseId, p.tillId, shops.money, total, actorId, payeeId, placedTill);
  if (!money) return "payload.purseId";
  const paid = { actorId, payeeId, money };
  if (p.purpose !== "sale") {
    if (shops.trustTerms?.length) {
      const wages = p.purpose === "wages";
      const holder = wages ? actorId : payeeId;
      const other = wages ? payeeId : actorId;
      const terms = shops.playerOffers?.filter(
        (row) => row.purpose === p.purpose && row.actorId === holder,
      );
      if (
        terms?.length
          ? !terms.some(
              (row) =>
                row.tillId === (wages ? p.purseId : p.tillId) &&
                personalAmount(policy, state, row, other).amount === p.quantity,
            )
          : dealRefused(policy, state, holder, other)
      )
        return "payload.quantity";
    }
    return { ...paid, purpose: p.purpose };
  }
  if (!stall) {
    const quote = shopPrice(policy, state, p.stockId, actorId);
    if (!quote || quote.actorId !== payeeId || quote.unitPrice !== p.unitPrice)
      return "payload.unitPrice";
    if (p.quantity > quote.available) return "payload.stockId";
  }
  const kind = find(p.stockId)?.resource?.kind;
  if (!kind || kind === shops.money) return "payload.stockId";
  const allowance = shopAllowance(
    state,
    shops,
    { actorId },
    stall ? { stall } : { stockId: p.stockId },
  );
  if (allowance && p.quantity > allowance.remaining)
    return `payload.quantity.limit.renewsAt.${allowance.renewsAt}`;
  const goods = leg(p.stockId, p.receiveId, kind, p.quantity, payeeId, actorId, p.stockId);
  return goods
    ? {
        ...paid,
        ...(allowance && { charge: allowance.charge }),
        purpose: "sale",
        goods,
        unitPrice: p.unitPrice,
        ...(stall && { stallOwnerId: stall.personaId }),
      }
    : "payload.stockId";
}

/** Check the same settlement and final loads when choosing work and authorizing payment. */
export function paymentRefusal(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  payload: unknown,
  actorId: string,
  map?: InstalledMap,
  buyingWork = false,
): string | undefined {
  const paid = payment(policy, state, payload as Pay, actorId, buyingWork);
  if (typeof paid === "string") return paid;

  if (!map?.carrying) return;
  const sent = changeAmounts(state, {
    type: "resource.transferred",
    payload: paid.money,
  });
  const next =
    paid.purpose === "sale"
      ? changeAmounts(sent, { type: "resource.transferred", payload: paid.goods })
      : sent;
  if (
    !(paid.purpose === "sale" && paid.stallOwnerId) &&
    !carries(map, next, characterHolder(paid.payeeId))
  )
    return "payload.tillId";
  if (paid.purpose === "sale" && !carries(map, next, characterHolder(paid.actorId)))
    return "payload.receiveId";
  return undefined;
}

export const paymentActs: WorldActs = {
  acts: {
    "shop.pay": {
      scope: (payload, input) => {
        const pricing = input.pack.pack.policy.shops?.listings.find(
          (row) => row.stockId === payload.stockId,
        )?.pricing;
        const named = input.people?.possessions.flatMap(({ holder, objectId }) =>
          holder.kind === "character" &&
          (holder.objectId === payload.actorId || holder.objectId === payload.payeeId)
            ? [objectId]
            : [],
        );
        return {
          named: named ?? [],
          personas: typeof payload.payeeId === "string" ? [payload.payeeId] : [],
          ...thingsScope(
            "actorId",
            "payeeId",
            "purseId",
            "tillId",
            "stockId",
            "receiveId",
            "inputId",
          )({ ...payload, inputId: pricing?.inputId }, input),
        };
      },
      emits: ["shop.paid"],
      bringsDecisionsForward: true,
      run: ({ state, input, payload, emit }) => {
        const paid = payment(
          input.pack.pack.policy,
          state,
          payload as Pay,
          input.attribution.effectiveActorId,
          input.buyingWork === true,
        );
        if (typeof paid === "string") throw new RangeError("payment was not checked");
        if (paid.purpose !== "sale") {
          emit({ type: "shop.paid", payload: paid });
          return;
        }
        const buyer = state.entities.find((row) => row.objectId === paid.actorId)!;
        const map = input.people?.policy ??
          input.search?.map ?? { entrySpaceId: buyer.spaceId, spaces: [], entities: [] };
        const { seen } = handlingAudience(
          state,
          buyer.spaceId,
          map,
          sensesOf(visitorsOf(state), undefined),
          input.salePerception ?? input.search?.perception,
          paid.stallOwnerId ? paid.goods.fromObjectId : paid.payeeId,
          undefined,
          paid.actorId,
        );
        const witnesses = seen.filter((id) => id !== paid.actorId && id !== paid.payeeId);
        emit({ type: "shop.paid", payload: { ...paid, witnesses } });
      },
    },
  },
  checks: [
    {
      order: 350,
      register: ({ registerPre }) =>
        registerPre(
          "shop.payment",
          ({ state, input, payload }) =>
            paymentRefusal(
              input.pack.pack.policy,
              state,
              payload,
              input.attribution.effectiveActorId,
              input.people?.policy,
              input.buyingWork,
            ),
          ["shop.pay"],
        ),
    },
  ],
};
