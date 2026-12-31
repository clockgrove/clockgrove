import {
  amountKind,
  answerDelivery,
  type ContainmentPayload,
  type Delivery,
  type DeliveryAction,
  type DeliveryFact,
  type DeliveryTerms,
  deliveryAnswer,
  findEntity,
  type Holder,
  handedOver,
  hasCharacter,
  isBuiltInKind,
  isCharacter,
  offerDelivery,
  parseDeliveryAction,
  sameHolder,
  type TradeSide,
  visitorTradeHolder,
  type WorldBehaviorPolicy,
  type WorldState,
  withDeliveries,
  withheldFrom,
} from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../../cognition/perceptions.js";
import {
  resolveResidentSpeechAudience,
  resolveVisitorSpeechAudience,
} from "../../perception/resolver.js";
import { spendsDelivery } from "../../world/delivery-reserve.js";
import { carriedStore, settleReturn } from "../../world/held-trades.js";
import type { WorldKernelInput } from "../../world/input.js";
import { dealRegard } from "../../world/prices.js";
import { availableForExchange } from "../../world/things.js";
import { isAsh, usableResource } from "../ash.js";
import { visitorsOf } from "../bodies.js";
import type { VisitorFamily } from "../family.js";
import type { InstalledMap } from "../possessions.js";
import { visitorItemById } from "../things.js";
import { residentUses } from "../witnesses.js";

declare module "../family.js" {
  interface VisitorFamilies {
    deliveries: true;
  }
}
export const deliveriesFamily: VisitorFamily<"deliveries"> = {
  id: "deliveries",
  world: {
    acts: {
      "delivery.act": {
        scope: ({ actorId, action }, input) => {
          const asked = parseDeliveryAction(action);
          const things = typeof actorId === "string" ? [actorId] : [];
          if (asked?.kind !== "delivery-offer")
            return {
              things,
              ...(asked?.kind === "delivery-accept" && { allVisitors: true as const }),
            };
          const { other, promised, storeId, inReturn } = asked;
          if (other.kind === "character") things.push(other.objectId);
          if (storeId) things.push(storeId);
          for (const goods of [promised, inReturn])
            if (goods && "objectId" in goods) things.push(goods.objectId);
          return {
            things,
            // A resident can accept immediately. Everyone present may hear it.
            ...(other.kind === "persona"
              ? { personas: [other.personaId] }
              : { allVisitors: true as const }),
            named: (input.people?.possessions ?? []).flatMap(({ objectId, holder }) =>
              (holder.kind === "character" && holder.objectId === actorId) ||
              sameHolder(holder, other as Holder)
                ? [objectId]
                : [],
            ),
          };
        },
        emits: ["delivery.acted"],
        bringsDecisionsForward: true,
        run: ({ state, input, payload, emit }) => {
          const result = residentAct(state, input, payload as ContainmentPayload<"delivery.act">);
          if (!result?.ok) throw new RangeError("delivery was not authorized");
          emit({ type: "delivery.acted", payload: { ...result.fact, actorId: result.actorId } });
        },
      },
    },
    checks: [
      {
        order: 91,
        register: ({ registerPre }) =>
          registerPre(
            "delivery.consent",
            ({ state, input, payload }) =>
              residentAct(state, input, payload as ContainmentPayload<"delivery.act">)?.ok
                ? undefined
                : "payload.action",
            ["delivery.act"],
          ),
      },
    ],
  },
  lengths: {
    "delivery-offer": 60000,
    "delivery-accept": 60000,
    "delivery-decline": 60000,
    "delivery-withdraw": 60000,
    "delivery-release": 60000,
  },
};

interface Exchange {
  perception?: WorldPerceptionPolicy | undefined;
  state: WorldState;
  policy: WorldBehaviorPolicy;
  by: Holder;
  spaceId: string;
  map?: InstalledMap | undefined;
  roles?: readonly string[] | undefined;
  recipientKey?: string;
}

// The second assent makes the terms public only to those who heard it in full.
function heardAgreement({ state, spaceId, perception, map }: Exchange, speaker: Holder) {
  const heard = (listener?: { observerId: string; spaceId: string }) =>
    !perception
      ? undefined
      : speaker.kind === "persona"
        ? resolveVisitorSpeechAudience(
            state,
            spaceId,
            speaker.personaId,
            "sound",
            perception.policy,
            listener,
          )
        : resolveResidentSpeechAudience(
            state,
            spaceId,
            speaker.objectId,
            perception.policy,
            listener,
          );
  const local = heard();
  const witnesses =
    perception?.actors
      .filter((id) => {
        const actor = findEntity(state.entities, id);
        return (
          local?.has(id) &&
          actor?.spaceId === spaceId &&
          isCharacter(actor) &&
          (!map || residentUses(map, actor, "hearing"))
        );
      })
      .sort() ?? [];
  const playerWitnesses = new Set<string>();
  for (const body of state.visitors ?? []) {
    if (
      body.spaceId !== spaceId ||
      body.steppedOut?.mode === "out" ||
      (speaker.kind === "persona" && body.personaId === speaker.personaId)
    )
      continue;
    const observerId = `scene:${body.personaId}`;
    if (!perception || heard({ observerId, spaceId })?.has(observerId))
      playerWitnesses.add(body.personaId);
  }
  return {
    ...(witnesses.length && { witnesses }),
    ...(playerWitnesses.size && { playerWitnesses: [...playerWitnesses].sort() }),
  };
}

function here({ state, spaceId }: Exchange, who: Holder) {
  if (who.kind === "persona")
    return visitorsOf(state)
      .using(who.personaId)
      .some((body) => body.spaceId === spaceId && body.needs?.diedBy === undefined);
  const body = findEntity(state.entities, who.objectId);
  return isCharacter(body) && body.spaceId === spaceId && body.movement?.status !== "active";
}

function usable({ state, policy }: Exchange, terms: DeliveryTerms) {
  const { give, storeId } = terms;
  if ("objectId" in give) {
    const thing = findEntity(state.entities, give.objectId);
    if (
      !thing ||
      hasCharacter(thing) ||
      !availableForExchange(thing) ||
      isAsh(state, thing.objectId)
    )
      return false;
  } else if (!isBuiltInKind(give.kind) && !amountKind(policy, give.kind)) return false;
  if (!storeId) return true;
  const store = findEntity(state.entities, storeId);
  if (!store || !availableForExchange(store) || isAsh(state, store.objectId) || hasCharacter(store))
    return false;
  return (
    !!store.containment?.capacity ||
    ("kind" in give && usableResource(state, store)?.kind === give.kind)
  );
}

function payment(ctx: Exchange, d: DeliveryTerms, goods: DeliveryTerms["give"]) {
  const { state, policy, by, spaceId, map, roles, recipientKey } = ctx;
  let side: TradeSide;
  let receiveObjectId: string | undefined;
  if ("kind" in goods) {
    const { kind, quantity } = goods;
    const plot = (who: Holder) =>
      who.kind === "persona"
        ? visitorTradeHolder(policy, state, who.personaId, kind)?.objectId
        : undefined;
    const objectId =
      carriedStore(state, d.creditor, kind, (r) => r.quantity >= quantity)?.objectId ??
      plot(d.creditor);
    if (!objectId) return;
    side = { ...goods, objectId };
    if (isBuiltInKind(kind)) {
      receiveObjectId =
        carriedStore(
          state,
          d.debtor,
          kind,
          (r) => r.capacity === undefined || r.capacity - r.quantity >= quantity,
        )?.objectId ?? plot(d.debtor);
      if (!receiveObjectId) return;
    }
  } else side = goods;
  if (
    handedOver(state, side, receiveObjectId).some((id) =>
      withheldFrom(state, policy.ownership, id, d.creditor),
    )
  )
    return;
  if (spendsDelivery(policy, state, d.creditor, side, receiveObjectId)) return;
  return settleReturn({
    state,
    policy,
    spaceId,
    self: by,
    offerer: sameHolder(by, d.creditor) ? d.debtor : d.creditor,
    payer: d.creditor,
    learnReturn: d.learnReturn,
    side,
    receiveObjectId,
    map,
    ...(roles && { roles }),
    recipientKey,
  });
}

const denied = {
  ok: false,
  code: "unavailable",
  reason: "That delivery cannot be agreed or changed now.",
} as const;

/** Names have been resolved by the caller. The acting holder comes from its authority. */
export function decideDelivery(ctx: Exchange, action: DeliveryAction, id: string) {
  return decideAs(ctx, action, id, ctx.by);
}

// A pack may supply the resident's assent. Payment still uses the command holder's roles.
function decideAs(ctx: Exchange, action: DeliveryAction, id: string, by: Holder) {
  const { state } = ctx;
  const { deliveries = [], simulationTime: at } = state;
  const accepted = (fact: DeliveryFact, next: readonly Delivery[], changed = state) => ({
    ok: true as const,
    fact,
    state: withDeliveries(changed, next),
  });
  if (action.kind === "delivery-offer") {
    const { role, other, kind, deadline, promised, ...goods } = action;
    const parties =
      role === "debtor" ? { debtor: by, creditor: other } : { debtor: other, creditor: by };
    const wanted =
      role === "debtor" &&
      by.kind === "persona" &&
      ctx.map &&
      goods.inReturn &&
      "objectId" in goods.inReturn
        ? visitorItemById(ctx.map, goods.inReturn.objectId)
        : undefined;
    const terms = {
      ...(ctx.recipientKey &&
        (wanted?.discoverBy || wanted?.group) && { learnReturn: ctx.recipientKey }),
      ...goods,
      give: promised,
      ...parties,
      deadline: BigInt(deadline),
      deliveryId: id,
    } as DeliveryTerms;
    const next = offerDelivery(deliveries, terms, by, at);
    if (!next || !here(ctx, terms.debtor) || !here(ctx, terms.creditor) || !usable(ctx, terms))
      return denied;
    return accepted({ action: kind, by, terms: { ...terms, deadline } }, next);
  }
  const { kind, deliveryId } = action;
  const audience = kind === "delivery-accept" ? heardAgreement(ctx, by) : {};
  const next = answerDelivery(deliveries, deliveryId, by, deliveryAnswer(kind), at, audience);
  if (!next) return denied;
  const fact = { by, action: kind, deliveryId, ...audience };
  if (kind !== "delivery-accept") return accepted(fact, next);
  const d = deliveries.find((one) => one.deliveryId === deliveryId)!;
  if (!here(ctx, d.debtor) || !here(ctx, d.creditor))
    return { ...denied, reason: "Both parties must be alive and here to agree to a delivery." };
  if (!usable(ctx, d)) return denied;
  if (!d.inReturn) return accepted(fact, next);
  const paid = payment(ctx, d, d.inReturn);
  if (!paid?.ok) return denied;
  return accepted({ ...fact, moves: paid.moves }, next, paid.state);
}

function sameGoods(a: DeliveryTerms["inReturn"], b: DeliveryTerms["inReturn"]) {
  if (!a || !b) return a === b;
  return "kind" in a
    ? "kind" in b && a.kind === b.kind && a.quantity === b.quantity
    : "objectId" in b && a.objectId === b.objectId;
}

/** A resident answers in the same transaction. Only the pack can authorize that second act. */
export function proposeOrAnswerDelivery(ctx: Exchange, action: DeliveryAction, id: string) {
  const offer = decideDelivery(ctx, action, id);
  if (
    !offer.ok ||
    action.kind !== "delivery-offer" ||
    action.other.kind !== "character" ||
    offer.fact.action !== "delivery-offer"
  )
    return offer;

  const { other, role, promised, inReturn, storeId, deadline } = action;
  const { policy, state, by } = ctx;
  const person = by.kind === "persona" ? by.personaId : by.objectId;
  const term = BigInt(deadline) - state.simulationTime;
  const trust = dealRegard(policy, state, other.objectId, person).trust;
  const allowed = policy.trading?.deliveryRules?.some(
    (rule) =>
      rule.actorId === other.objectId &&
      rule.role !== role &&
      rule.storeId === storeId &&
      sameGoods(rule.promised, promised) &&
      sameGoods(rule.inReturn, inReturn) &&
      term <= BigInt(rule.maxTermMs) &&
      trust >= rule.minTrust,
  );
  if (!allowed) return denied;
  const agreed = decideAs(
    { ...ctx, state: offer.state },
    { kind: "delivery-accept", deliveryId: id },
    id,
    other as Holder,
  );
  if (!agreed.ok || agreed.fact.action !== "delivery-accept") return denied;
  const fact: DeliveryFact = {
    ...offer.fact,
    acceptedBy: other.objectId,
    ...(agreed.fact.witnesses && { witnesses: agreed.fact.witnesses }),
    ...(agreed.fact.playerWitnesses && { playerWitnesses: agreed.fact.playerWitnesses }),
    ...(agreed.fact.moves && { moves: agreed.fact.moves }),
  };
  return { ...agreed, fact };
}

function residentAct(
  state: WorldState,
  input: WorldKernelInput,
  { actorId, action }: ContainmentPayload<"delivery.act">,
) {
  const actor = findEntity(state.entities, actorId);
  if (
    input.asMember ||
    input.attribution.effectiveActorId !== actorId ||
    !isCharacter(actor) ||
    !("command" in input.input) ||
    !input.input.command
  )
    return;
  const result = proposeOrAnswerDelivery(
    {
      state,
      policy: input.pack.pack.policy,
      perception: input.deliveryPerception,
      by: { kind: "character", objectId: actor.objectId },
      spaceId: actor.spaceId,
      map: input.people?.policy,
    },
    action,
    input.input.command.commandId,
  );
  return result.ok ? { ...result, actorId: actor.objectId } : undefined;
}
