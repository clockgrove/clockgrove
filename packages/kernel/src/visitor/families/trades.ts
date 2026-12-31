import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  amountKind,
  applyTradeMoves,
  type ContainmentPayload,
  createWorldState,
  DomainValidationError,
  type Holder,
  isBuiltInKind,
  isTradeAmount,
  isVisitorTradeOffer,
  offererStore,
  reduceWorldEvent,
  type TradeAcceptPayload,
  type TradeAmount,
  type TradeDeclinePayload,
  type TradeMoves,
  type TradeOffer,
  type TradeOfferPayload,
  type TradeSide,
  tradeDisagreement,
  tradeLimits,
  tradeParties,
  type VisitorTradeFact,
  type VisitorTradeOffer,
  visitorTradeHolder,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
  withTrade,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../../canonical.js";
import { reduceOnce } from "../../reducers/world.js";
import { acceptScope, offerScope } from "../../scopes.js";
import type { WorldActs } from "../../world/acts.js";
import { passAmountPath } from "../../world/amount-rules.js";
import { spendsDelivery } from "../../world/delivery-reserve.js";
import { withoutVersion } from "../../world/events.js";
import { executing } from "../../world/executing.js";
import {
  carriedStore,
  carries,
  movesHands,
  settleByHand,
  tradeGoods,
  tradesEnding,
} from "../../world/held-trades.js";
import type { WorldKernelInput, WorldSemanticEvent } from "../../world/input.js";
import { sharedWorld } from "../../world/ownership.js";
import { dealRefused } from "../../world/prices.js";
import { carriedHolder, heldBy, active as stillThere } from "../../world/things.js";
import { transferAvailablePath, transferBatchPath } from "../../world/transfers.js";
import { usableResource } from "../ash.js";
import { sensesOf, visitorsOf } from "../bodies.js";
import type { VisitorFamily } from "../family.js";
import { tiedToAnother } from "../fastenings.js";
import { keptFromTrade } from "../owning.js";
import { givingDenial, type InstalledMap } from "../possessions.js";
import { visitorItemById } from "../things.js";

function offererOf(open: TradeOffer) {
  return isVisitorTradeOffer(open)
    ? { offererPersonaId: open.personaId }
    : { offererActorId: open.actorId as ObjectId };
}
/** The two ordinary transfers that settle an offer of amounts, each into the store given for it. */
function tradeTransfers(
  give: TradeAmount,
  want: TradeAmount,
  offererInto: string,
  acceptorInto: string,
): readonly [ContainmentPayload<"resource.transfer">, ContainmentPayload<"resource.transfer">] {
  const pour = ({ objectId, kind, quantity }: TradeAmount, toObjectId: string) => ({
    schemaVersion: 1 as const,
    fromObjectId: objectId,
    toObjectId,
    kind,
    quantity,
  });
  return [pour(give, acceptorInto), pour(want, offererInto)];
}
/** Whether a visitor has anything here to trade: a plot's can and basket, or something in hand. */
function tradesAsVisitor(policy: WorldBehaviorPolicy, state: WorldState, personaId: string) {
  return (
    visitorTradeHolder(policy, state, personaId, "food") !== undefined ||
    visitorTradeHolder(policy, state, personaId, "water") !== undefined ||
    state.entities.some(
      ({ heldBy: holder }) => holder?.kind === "persona" && holder.personaId === personaId,
    )
  );
}
/** What asks each owner's leave, in a world more than one player has been in. */
const sharedConsent = ({ ownership }: WorldBehaviorPolicy, state: WorldState) =>
  sharedWorld(state) ? { ...(ownership && { ownership }), consent: true as const } : {};
function afterTransfer(
  state: WorldState,
  transfer: ContainmentPayload<"resource.transfer">,
): WorldState {
  const delta = (id: string) =>
    id === transfer.fromObjectId
      ? -transfer.quantity
      : id === transfer.toObjectId
        ? transfer.quantity
        : 0;
  return {
    ...state,
    entities: state.entities.map((entity) => {
      const change = delta(entity.objectId);
      if (!change) return entity;
      const supply = usableResource(state, entity)!;
      return { ...entity, resource: { ...supply, quantity: supply.quantity + change } };
    }),
  };
}
/**
 * The first trade check a `trade.*` command fails ([trades](../../../../domain/docs/trades.md)). Every
 * holder is the trader's own or carried by it and never a plant, so a plot's harvest gate holds.
 */
function tradeRefusal(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  type: string,
  payload: unknown,
  effectiveActorId: string | undefined,
  /** What judges things that change hands, for a command given it. */
  people?: WorldKernelInput["people"],
): { readonly path: string; readonly check: string } | undefined {
  if (
    type !== "trade.offer" &&
    type !== "trade.accept" &&
    type !== "trade.withdraw" &&
    type !== "trade.decline"
  )
    return undefined;
  const refuse = (path: string, check: string) => ({ path, check: `trade.${check}@1` });
  if (policy.trading === undefined || state.trades === undefined)
    return refuse("policy.trading", "trading");
  const trader = (id: string) => {
    const entity = state.entities.find((entry) => entry.objectId === id);
    return entity?.actor !== undefined && stillThere(entity) && entity.movement?.status !== "active"
      ? entity
      : undefined;
  };
  const holds = (objectId: string, ownerId: string, kind: string) =>
    !state.ecology?.plants.some((plant) => plant.objectId === objectId) &&
    usableResource(state, heldBy(state, objectId, ownerId))?.kind === kind;
  /** Whether a side is something its giver has: an amount in a store of theirs, or by hand. */
  const has = (who: Holder, side: TradeSide) => tradeGoods(policy, state, who, side) !== undefined;
  /** Whether `who` could take the side into `intoId`: a store of its kind, or a hand. */
  const takes = (who: Holder, side: TradeSide, intoId: string | undefined) =>
    intoId === undefined
      ? !isTradeAmount(side) || amountKind(policy, side.kind) !== undefined
      : isTradeAmount(side) && has(who, { ...side, objectId: intoId });
  const p = payload as TradeOfferPayload &
    TradeAcceptPayload & { readonly toActorId?: string; readonly toPersonaId?: string };
  const actor = trader(p.actorId);
  if (actor === undefined) return refuse("payload.actorId", "actor");
  if (effectiveActorId !== p.actorId) return refuse("attribution.effectiveActorId", "actor");
  if (type === "trade.offer") {
    if (state.trades.some((entry) => entry.tradeId === p.tradeId))
      return refuse("payload.tradeId", "offer");
    if (state.trades.length >= tradeLimits(policy).open) return refuse("state.trades", "offer");
    const { toActorId, toPersonaId } = p;
    const counterpart = state.entities.find((entry) => entry.objectId === toActorId);
    if (toPersonaId !== undefined) {
      if (!tradesAsVisitor(policy, state, toPersonaId))
        return refuse("payload.toPersonaId", "actor");
    } else if (
      toActorId === p.actorId ||
      counterpart?.actor === undefined ||
      !stillThere(counterpart)
    )
      return refuse("payload.toActorId", "actor");
    if (dealRefused(policy, state, p.actorId, toPersonaId ?? toActorId!))
      return refuse(
        toPersonaId === undefined ? "payload.toActorId" : "payload.toPersonaId",
        "offer",
      );
    const { from, to } = tradeParties(p);
    if (!has(from, p.give)) return refuse("payload.give.objectId", "holder");
    if (spendsDelivery(policy, state, from, p.give))
      return refuse("payload.give.objectId", "quantity");
    if (!takes(from, p.want, p.receiveObjectId)) return refuse("payload.receiveObjectId", "holder");
    if (!has(to, p.want)) return refuse("payload.want.objectId", "holder");
    return isTradeAmount(p.give) &&
      usableResource(state, tradeGoods(policy, state, from, p.give)!)!.quantity < p.give.quantity
      ? refuse("payload.give.quantity", "quantity")
      : undefined;
  }
  const index = state.trades.findIndex((entry) => entry.tradeId === p.tradeId);
  const open = state.trades[index];
  if (open === undefined) return refuse("payload.tradeId", "offer");
  if (type === "trade.withdraw")
    return "actorId" in open && open.actorId === p.actorId
      ? undefined
      : refuse("payload.actorId", "actor");
  const at = `state.trades[${index}]`;
  if (!("toActorId" in open) || open.toActorId !== p.actorId)
    return refuse("payload.actorId", "actor");
  if (type === "trade.decline") return undefined;
  const sender = isVisitorTradeOffer(open) ? open.personaId : open.actorId;
  if (
    dealRefused(policy, state, p.actorId, sender) ||
    (!isVisitorTradeOffer(open) && dealRefused(policy, state, sender, p.actorId))
  )
    return refuse("payload.tradeId", "offer");
  const parties = tradeParties(open);
  if (spendsDelivery(policy, state, parties.from, open.give, p.receiveObjectId))
    return refuse(`${at}.give.objectId`, "quantity");
  if (spendsDelivery(policy, state, parties.to, open.want, offererStore(open)))
    return refuse(`${at}.want.objectId`, "quantity");
  if (movesHands(state, open, p.receiveObjectId)) {
    if ("actorId" in open && trader(open.actorId) === undefined)
      return refuse(`${at}.actorId`, "actor");
    const settled = settleByHand({
      policy,
      state,
      open,
      receiveObjectId: p.receiveObjectId,
      spaceId: actor.spaceId,
      map: people === undefined ? undefined : { ...people.policy, ...sharedConsent(policy, state) },
    });
    if (settled.ok) return undefined;
    const { code, side } = settled;
    if (code === "out-of-reach") return refuse("payload.actorId", "reach");
    if (code === "too-much") return refuse(`${at}.${side}.objectId`, "quantity");
    if (code === "full")
      return refuse(
        side === "give" ? "payload.receiveObjectId" : `${at}.receiveObjectId`,
        "holder",
      );
    return refuse(`${at}.${side}.objectId`, "holder");
  }
  // Both sides are poured from store to store.
  const { receiveObjectId } = open;
  if (
    !isTradeAmount(open.give) ||
    !isTradeAmount(open.want) ||
    receiveObjectId === undefined ||
    p.receiveObjectId === undefined
  )
    return refuse(`${at}.give.objectId`, "holder");
  if (isVisitorTradeOffer(open)) {
    // A visitor's goods are its plot's can and basket, still in place, where its plot grows.
    const give = visitorTradeHolder(policy, state, open.personaId, open.give.kind);
    const receive = visitorTradeHolder(policy, state, open.personaId, open.want.kind);
    if (give?.objectId !== open.give.objectId) return refuse(`${at}.give.objectId`, "holder");
    if (receive?.objectId !== receiveObjectId) return refuse(`${at}.receiveObjectId`, "holder");
    if (give.spaceId !== actor.spaceId) return refuse("payload.actorId", "reach");
  } else {
    const offerer = trader(open.actorId);
    if (offerer === undefined) return refuse(`${at}.actorId`, "actor");
    if (offerer.spaceId !== actor.spaceId) return refuse("payload.actorId", "reach");
    if (!holds(open.give.objectId, open.actorId, open.give.kind))
      return refuse(`${at}.give.objectId`, "holder");
    if (!holds(receiveObjectId, open.actorId, open.want.kind))
      return refuse(`${at}.receiveObjectId`, "holder");
  }
  if (!holds(open.want.objectId, p.actorId, open.want.kind))
    return refuse(`${at}.want.objectId`, "holder");
  if (!holds(p.receiveObjectId, p.actorId, open.give.kind))
    return refuse("payload.receiveObjectId", "holder");
  const [give, want] = tradeTransfers(open.give, open.want, receiveObjectId, p.receiveObjectId);
  if (transferBatchPath(state, give) !== undefined)
    return refuse("payload.receiveObjectId", "holder");
  if (transferAvailablePath(state, give) !== undefined)
    return refuse(`${at}.give.quantity`, "quantity");
  // Each side pays from what it holds before the trade, never from what the trade brings it.
  if (transferAvailablePath(state, want) !== undefined)
    return refuse(`${at}.want.quantity`, "quantity");
  for (const [side, { fromObjectId, toObjectId, quantity }] of [
    ["give", give],
    ["want", want],
  ] as const) {
    const passed = { from: fromObjectId, to: toObjectId, quantity };
    const fields = { from: "holder", to: "holder", quantity: "quantity" } as const;
    const stopped = passAmountPath(policy, state, passed, fields);
    if (stopped !== undefined) return refuse(`${at}.${side}.quantity`, stopped);
  }
  const moved = afterTransfer(state, give);
  if (transferBatchPath(moved, want) !== undefined)
    return refuse(`${at}.receiveObjectId`, "holder");
  if (transferAvailablePath(moved, want) !== undefined)
    return refuse(`${at}.want.quantity`, "quantity");
  if (people) {
    const next = afterTransfer(moved, want);
    const { from, to } = tradeParties(open);
    if (!carries(people.policy, next, to)) return refuse(`${at}.give.quantity`, "quantity");
    if (!carries(people.policy, next, from)) return refuse(`${at}.want.quantity`, "quantity");
  }
  return undefined;
}
/** All that accepting `open` moves, for a command whose checks have passed. */
function settlement(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  open: TradeOffer,
  receiveObjectId: string | undefined,
  spaceId: string,
): TradeMoves | undefined {
  if (movesHands(state, open, receiveObjectId)) {
    const settled = settleByHand({ policy, state, open, receiveObjectId, spaceId });
    return settled.ok ? settled.moves : undefined;
  }
  const { give, want, receiveObjectId: into } = open;
  if (!isTradeAmount(give) || !isTradeAmount(want) || !into || !receiveObjectId) return undefined;
  const changes = tradeTransfers(give, want, into, receiveObjectId).map(
    ({ schemaVersion: _version, ...payload }) =>
      ({ type: "resource.transferred", payload }) as TradeMoves["changes"][number],
  );
  return { changes, hands: [] };
}
/**
 * `trades.journaled@1`: every trade event was allowed where it was journaled, and a settlement moved
 * exactly what its offer and receiving holder name.
 */
function tradeJournalDisagreement(
  initial: WorldState,
  final: WorldState,
  events: readonly WorldSemanticEvent[],
): string | undefined {
  const policy = executing.policy;
  const relevant = events.some((event) => event.type.startsWith("trade."));
  if (policy === undefined || !relevant)
    return relevant
      ? "events"
      : canonicalSerialize(initial.trades ?? null) === canonicalSerialize(final.trades ?? null)
        ? policy === undefined
          ? undefined
          : tradeDisagreement(policy, final)
        : "state.trades";
  const mismatch = tradeDisagreement(policy, final);
  if (mismatch !== undefined) return mismatch;
  let state = initial;
  for (const [index, event] of events.entries()) {
    const actor = event.attribution.effectiveActorId;
    let problem: string | undefined;
    if (event.type === "trade.offered" || event.type === "trade.withdrawn") {
      const type = event.type === "trade.offered" ? "trade.offer" : "trade.withdraw";
      const command = { schemaVersion: 1, ...event.payload };
      problem = tradeRefusal(state, policy, type, command, actor)?.path;
      if (
        event.type === "trade.offered" &&
        event.payload.durationMs !== tradeLimits(policy).durationMs
      )
        problem = "payload.durationMs";
    } else if (event.type === "trade.declined") {
      const { tradeId, actorId, ...offerer } = event.payload;
      const open = state.trades?.find((entry) => entry.tradeId === tradeId);
      const command = { schemaVersion: 1, tradeId, actorId };
      problem = tradeRefusal(state, policy, "trade.decline", command, actor)?.path;
      if (open === undefined || canonicalSerialize(offererOf(open)) !== canonicalSerialize(offerer))
        problem ??= "payload.tradeId";
    } else if (event.type === "trade.lapsed") {
      // It ends no offer that may still be answered and kept.
      const at = { ...state, simulationTime: event.simulationTime };
      const ends = tradesEnding(policy, at).find(
        ({ tradeId }) => tradeId === event.payload.tradeId,
      );
      if (canonicalSerialize(ends ?? null) !== canonicalSerialize(event.payload))
        problem = "payload.tradeId";
    } else if (event.type === "trade.settled") {
      const { tradeId, actorId, receiveObjectId, moves, ...offerer } = event.payload;
      const open = state.trades?.find((entry) => entry.tradeId === tradeId);
      const command = { schemaVersion: 1, tradeId, actorId, receiveObjectId };
      problem = tradeRefusal(state, policy, "trade.accept", command, actor)?.path;
      if (open === undefined || canonicalSerialize(offererOf(open)) !== canonicalSerialize(offerer))
        problem ??= "payload.tradeId";
      else if (problem === undefined) {
        const spaceId = state.entities.find((entry) => entry.objectId === actorId)!.spaceId;
        const settled = settlement(policy, state, open, receiveObjectId, spaceId);
        if (canonicalSerialize(settled ?? null) !== canonicalSerialize(moves ?? null))
          problem = "payload.moves";
      }
    }
    if (problem !== undefined) return `events[${index}].${problem}`;
    try {
      state = reduceOnce(state, event);
    } catch {
      return `events[${index}].payload`;
    }
  }
  return canonicalSerialize(state.trades ?? null) === canonicalSerialize(final.trades ?? null)
    ? undefined
    : "state.trades";
}

/** What a visitor asks of a trade ([trades](../../../../domain/docs/trades.md#visitor-offers)). */
export type VisitorTradeAction =
  | {
      readonly kind: "trade-offer";
      /** A grower's actor id or another visitor's persona id. */
      readonly to: string;
      /**
       * With a quantity, a kind (food, water or a declared one), or the thing of theirs that holds it.
       * Without, a whole thing they hold.
       */
      readonly give: string;
      readonly giveQuantity?: number;
      readonly want: string;
      readonly wantQuantity?: number;
    }
  | {
      readonly kind: "trade-accept" | "trade-decline" | "trade-withdraw";
      readonly tradeId: string;
    };

export interface TradeVisitor {
  readonly visitorKey?: string;
  readonly personaId: string;
  readonly spaceId: string;
  /**
   * Whom this visitor names as `to`, undefined when they know no one by it. Without it, `to` is
   * canonical.
   */
  readonly partyOf?: (operand: string) => string | undefined;
  /** Which thing they name, as `partyOf` says whom. */
  readonly thingOf?: (operand: string) => string | undefined;
  /** The map their hands move and are weighed by. */
  readonly policy?: InstalledMap;
  readonly roles?: readonly string[];
}

export type VisitorTradeRefusalCode =
  | "no-trading"
  | "no-plot"
  | "unknown-kind"
  | "too-much"
  | "not-here"
  | "invalid-quantity"
  | "unknown-party"
  | "offers-full"
  | "unknown-offer"
  | "not-yours"
  | "out-of-reach"
  | "short"
  | "full"
  | "policy-denied";

export type VisitorTradeDecision =
  | { readonly ok: true; readonly fact: VisitorTradeFact; readonly state: WorldState }
  | { readonly ok: false; readonly code: VisitorTradeRefusalCode; readonly reason: string };

type Refusal = Extract<VisitorTradeDecision, { ok: false }>;

function refuse(code: VisitorTradeRefusalCode, reason: string): Refusal {
  return { ok: false, code, reason };
}

function missingStore(policy: WorldBehaviorPolicy, state: WorldState, spaceId: string) {
  const plots = policy.plots?.entries.some(
    (plot) => plot.ownerActorId === undefined && entityOf(state, plot.plantId)?.spaceId === spaceId,
  );
  return plots
    ? refuse("no-plot", "Use a plot store here or carry something that holds those goods.")
    : refuse("short", "You need to carry something that holds those goods.");
}

function active(entity: WorldEntity | undefined): entity is WorldEntity {
  return (
    entity !== undefined && (entity.lifecycle === undefined || entity.lifecycle.status === "active")
  );
}

function entityOf(state: WorldState, objectId: string): WorldEntity | undefined {
  return state.entities.find((entry) => entry.objectId === objectId);
}

/** A living grower. One out walking can still be made an offer, and answers when it gets there. */
function grower(state: WorldState, actorId: string): WorldEntity | undefined {
  const entity = entityOf(state, actorId);
  return entity?.actor !== undefined && active(entity) ? entity : undefined;
}

function wholeNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** The counterparty's name for an offer: the persona or the grower it is made to. */
function counterpartyOf(offer: TradeOffer): string {
  return "toPersonaId" in offer ? offer.toPersonaId : offer.toActorId;
}

function offer(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  visitor: TradeVisitor,
  action: Extract<VisitorTradeAction, { kind: "trade-offer" }>,
): VisitorTradeFact | Refusal {
  const { personaId } = visitor;
  const { giveQuantity, wantQuantity } = action;
  const poured =
    giveQuantity !== undefined &&
    wantQuantity !== undefined &&
    isBuiltInKind(action.give) &&
    isBuiltInKind(action.want);
  const me = tradeHolder(state, personaId);
  // A plot's goods go from store to store; what is in a hand, on either side, by hand.
  const to = visitor.partyOf === undefined ? action.to : visitor.partyOf(action.to);
  const byHand = (who: string | undefined, kind: string) =>
    who !== undefined &&
    visitorTradeHolder(policy, state, who, kind) === undefined &&
    carriedStore(state, tradeHolder(state, who), kind)?.heldBy !== undefined;
  if (
    !poured ||
    byHand(personaId, action.give) ||
    byHand(personaId, action.want) ||
    byHand(to, action.want)
  )
    return offerFromHands(policy, state, visitor, action, me, to);
  const give = visitorTradeHolder(policy, state, personaId, action.give);
  const receive = visitorTradeHolder(policy, state, personaId, action.want);
  if (give === undefined || receive === undefined)
    return missingStore(policy, state, visitor.spaceId);
  if (visitor.spaceId !== give.spaceId)
    return refuse("not-here", `You must be where ${give.plot.name} grows to trade.`);
  if (!wholeNumber(giveQuantity) || !wholeNumber(wantQuantity))
    return refuse("invalid-quantity", "Give and ask for whole numbers of at least one.");
  if ((usableResource(state, entityOf(state, give.objectId))?.quantity ?? 0) < giveQuantity)
    return refuse("short", `You have less than ${giveQuantity} ${action.give} to give.`);
  const unknown = refuse("unknown-party", "Offer to someone here who holds what you want.");
  if (to === undefined) return unknown;
  let wantObjectId: string | undefined;
  if (grower(state, to) !== undefined) {
    if (entityOf(state, to)!.spaceId !== give.spaceId) return unknown;
    wantObjectId = carriedHolder(state, to, action.want as "food" | "water");
  } else {
    const theirs = visitorTradeHolder(policy, state, to, action.want);
    if (to === personaId || theirs === undefined || theirs.spaceId !== give.spaceId) return unknown;
    wantObjectId = theirs.objectId;
  }
  if (wantObjectId === undefined)
    return refuse("unknown-party", `They carry nothing that holds ${action.want}.`);
  return offered(policy, state, personaId, tradeHolder(state, to), {
    give: { objectId: give.objectId, kind: action.give, quantity: giveQuantity },
    receiveObjectId: receive.objectId,
    want: { objectId: wantObjectId, kind: action.want, quantity: wantQuantity },
  });
}

/** Who an id names: a resident here, or else a visitor. */
const tradeHolder = (state: WorldState, id: string): Holder =>
  grower(state, id) === undefined
    ? { kind: "persona", personaId: id as WorldPersonaId }
    : { kind: "character", objectId: id as ObjectId };

/** The offer as it stands open, once both sides of it are known to be there. */
function offered(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  personaId: string,
  to: Holder,
  sides: Pick<VisitorTradeOffer, "give" | "receiveObjectId" | "want">,
): VisitorTradeFact | Refusal {
  const tradeId = `visitor-offer-${state.revision + 1n}`;
  const limits = tradeLimits(policy);
  const trades = state.trades!;
  if (trades.some((entry) => entry.tradeId === tradeId))
    return refuse("offers-full", "An offer with that name is already open.");
  if (trades.length >= limits.open)
    return refuse("offers-full", "This market has no room for more offers.");
  let mine = 0;
  for (const entry of trades)
    if (isVisitorTradeOffer(entry) && entry.personaId === personaId && ++mine >= limits.player)
      return refuse("offers-full", "Withdraw one of your open offers here first.");
  return {
    action: "trade-offer",
    durationMs: limits.durationMs,
    personaId,
    offer: {
      tradeId,
      personaId,
      ...sides,
      ...(to.kind === "persona" ? { toPersonaId: to.personaId } : { toActorId: to.objectId }),
    },
  };
}

/**
 * An offer in which a hand gives or takes: any thing or amount the visitor has for any the other has,
 * be they a visitor or a resident.
 */
function offerFromHands(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  { personaId, spaceId, policy: map, roles = [], thingOf = (operand) => operand }: TradeVisitor,
  { give, giveQuantity, want, wantQuantity }: Extract<VisitorTradeAction, { kind: "trade-offer" }>,
  me: Holder,
  party: string | undefined,
): VisitorTradeFact | Refusal {
  /** What an amount is named by: its kind, or else the very thing that holds it. */
  const amountOf = (named: string) => {
    if (isBuiltInKind(named) || amountKind(policy, named)) return { kind: named };
    const objectId = thingOf(named);
    const kind = objectId && usableResource(state, entityOf(state, objectId))?.kind;
    return { objectId, kind: kind || undefined };
  };
  const [gives, wants] = [amountOf(give), amountOf(want)];
  for (const [named, { kind }, quantity] of [
    [give, gives, giveQuantity],
    [want, wants, wantQuantity],
  ] as const) {
    if (quantity === undefined) continue;
    if (kind === undefined) return refuse("unknown-kind", `Nobody here knows what ${named} is.`);
    if (!wholeNumber(quantity))
      return refuse("invalid-quantity", "Give and ask for whole numbers of at least one.");
  }
  /** What `who` has of a side: the named thing whole, or where they have some of the kind. */
  const goods = (
    who: Holder,
    named: string,
    { kind, objectId: source }: ReturnType<typeof amountOf>,
    quantity: number | undefined,
  ) => {
    const objectId =
      quantity === undefined ? thingOf(named) : (source ?? storeOf(policy, state, who, kind!));
    if (objectId === undefined) return undefined;
    const side = {
      objectId,
      ...(quantity !== undefined && { kind, quantity }),
    } as TradeSide;
    const thing = tradeGoods(policy, state, who, side);
    return thing && { side, thing };
  };
  const mine = goods(me, give, gives, giveQuantity);
  const [giveKind, wantKind] = [gives.kind ?? give, wants.kind ?? want];
  const intoStore = wantQuantity !== undefined && isBuiltInKind(wantKind);
  const receive = intoStore ? storeOf(policy, state, me, wantKind) : undefined;
  if (mine === undefined && (giveQuantity === undefined || gives.objectId !== undefined))
    return refuse("short", "You are not holding that, or it is not yours to hand over.");
  if (mine === undefined && isBuiltInKind(giveKind)) return missingStore(policy, state, spaceId);
  if (intoStore && receive === undefined) return missingStore(policy, state, spaceId);
  const count = usableResource(state, mine?.thing)?.quantity ?? 0;
  if (mine === undefined || (giveQuantity !== undefined && count < giveQuantity))
    return refuse("short", `You have less than ${giveQuantity} ${giveKind} to give.`);
  const { objectId, spaceId: at } = mine.thing;
  if (at !== spaceId) return refuse("not-here", "What you offer is not here.");
  if (
    giveQuantity !== undefined &&
    amountKind(policy, giveKind)?.splits === false &&
    count !== giveQuantity
  )
    return refuse("invalid-quantity", `The ${giveKind} go all together or not at all.`);
  const poured = giveQuantity !== undefined && isBuiltInKind(giveKind);
  const to = party === undefined ? undefined : tradeHolder(state, party);
  if (to !== undefined && !poured && keptFromTrade(map, state, objectId, me, to))
    return refuse(
      "not-yours",
      `The ${giveQuantity === undefined ? "thing" : giveKind} you hold is another's, who has not said you may.`,
    );
  const unknown = refuse(
    "unknown-party",
    `Nobody of that name here has ${wantQuantity === undefined ? "that" : wantKind} to trade.`,
  );
  if (to === undefined || party === personaId) return unknown;
  // Only now are the offerer's roles known; whoever accepts asks again for the rest.
  const visitor = { personaId: personaId as WorldPersonaId, spaceId: spaceId as SpaceId, roles };
  if (map && !poured && tiedToAnother(map, state, objectId))
    return refuse("policy-denied", "That is fastened to something else.");
  const denied =
    map &&
    !poured &&
    givingDenial(
      map,
      state,
      { ...visitor, senses: sensesOf(visitorsOf(state), undefined), presentPersonas: [] },
      objectId,
      to,
    );
  if (denied) return refuse("policy-denied", denied);
  const theirs = goods(to, want, wants, wantQuantity);
  if (theirs === undefined || theirs.thing.spaceId !== spaceId) return unknown;
  return offered(policy, state, personaId, to, {
    give: mine.side,
    ...(receive !== undefined && { receiveObjectId: receive }),
    want: theirs.side,
  });
}

/** Where `who` has some of `kind`: their plot's can or basket, or else what they have on them. */
function storeOf(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  who: Holder,
  kind: string,
): string | undefined {
  const plot =
    who.kind === "persona" ? visitorTradeHolder(policy, state, who.personaId, kind) : undefined;
  return plot?.objectId ?? carriedStore(state, who, kind)?.objectId;
}

function accept(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  visitor: TradeVisitor,
  open: TradeOffer & { toPersonaId: string },
): VisitorTradeFact | Refusal {
  const { personaId } = visitor;
  const { give: gives, want: wants } = open;
  const self = tradeParties(open).to;
  const intoStore = isTradeAmount(gives) && isBuiltInKind(gives.kind);
  const into = intoStore ? storeOf(policy, state, self, gives.kind) : undefined;
  if (spendsDelivery(policy, state, tradeParties(open).from, gives, into))
    return refuse("short", "Those goods are unavailable.");
  if (!isVisitorTradeOffer(open) && grower(state, open.actorId)?.movement?.status === "active")
    return refuse("out-of-reach", "They are out walking; accept when they stop.");
  if (
    !isTradeAmount(gives) ||
    !isTradeAmount(wants) ||
    !intoStore ||
    (into !== undefined && movesHands(state, open, into))
  ) {
    if (intoStore && into === undefined) return missingStore(policy, state, visitor.spaceId);
    const { spaceId, policy: map, roles } = visitor;
    const asked = {
      policy,
      state,
      open,
      receiveObjectId: into,
      recipientKey: visitor.visitorKey,
      spaceId,
      map,
      ...(roles && { roles }),
    };
    const settled = settleByHand(asked);
    return settled.ok
      ? {
          action: "trade-accept",
          personaId,
          tradeId: open.tradeId,
          ...(into !== undefined && { receiveObjectId: into }),
          moves: settled.moves,
        }
      : refuse(settled.code, settled.reason);
  }
  const mine = visitorTradeHolder(policy, state, personaId, wants.kind);
  const receive = visitorTradeHolder(policy, state, personaId, gives.kind);
  if (mine === undefined || receive === undefined)
    return missingStore(policy, state, visitor.spaceId);
  if (visitor.spaceId !== mine.spaceId)
    return refuse("not-here", `You must be where ${mine.plot.name} grows to trade.`);
  // Both sides are checked again now: a visitor's goods must still be its plot's, in place, and a
  // grower's still carried.
  const holder = (kind: string, objectId: string) =>
    isVisitorTradeOffer(open)
      ? visitorTradeHolder(policy, state, open.personaId, kind)
      : grower(state, open.actorId) && heldBy(state, objectId, open.actorId);
  const give = holder(gives.kind, gives.objectId);
  const store = open.receiveObjectId!;
  const theirs = holder(wants.kind, store);
  if (
    give?.objectId !== gives.objectId ||
    theirs?.objectId !== store ||
    mine.objectId !== wants.objectId
  )
    return refuse("short", "The goods this offer names are no longer where they were.");
  if (
    !isVisitorTradeOffer(open) &&
    keptFromTrade(
      visitor.policy,
      state,
      give.objectId,
      { kind: "character", objectId: open.actorId as ObjectId },
      { kind: "persona", personaId: personaId as WorldPersonaId },
    )
  )
    return refuse("not-yours", `The ${gives.kind} is not theirs to trade.`);
  if (give.spaceId !== mine.spaceId) return refuse("out-of-reach", "They are out of reach.");
  const [outward, back] = tradeTransfers(gives, wants, store, receive.objectId);
  if (transferAvailablePath(state, outward) !== undefined)
    return refuse("short", `They no longer have ${gives.quantity} ${gives.kind} to give.`);
  if (transferAvailablePath(state, back) !== undefined)
    return refuse("short", `You no longer have ${wants.quantity} ${wants.kind} to give.`);
  if (transferBatchPath(state, outward) !== undefined)
    return refuse("full", `Your ${gives.kind} cannot take that now.`);
  const moved = applyTransfer(state, personaId, outward);
  if (
    transferBatchPath(moved, back) !== undefined ||
    transferAvailablePath(moved, back) !== undefined
  )
    return refuse("full", `Their ${wants.kind} cannot take that now.`);
  if (
    visitor.policy &&
    !carries(visitor.policy, afterTransfer(moved, back), tradeParties(open).from)
  )
    return refuse("too-much", "That would be more than they can carry.");
  return {
    action: "trade-accept",
    personaId,
    tradeId: open.tradeId,
    receiveObjectId: receive.objectId,
  };
}

function decide(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  visitor: TradeVisitor,
  action: VisitorTradeAction,
): VisitorTradeFact | Refusal {
  if (policy.trading === undefined || state.trades === undefined)
    return refuse("no-trading", "No one trades in this world.");
  if (action.kind === "trade-offer") {
    const result = offer(policy, state, visitor, action);
    if (!("offer" in result) || !visitor.policy || !visitor.visitorKey) return result;
    const wanted = visitorItemById(visitor.policy, result.offer.want.objectId);
    if (!wanted?.discoverBy && !wanted?.group) return result;
    return { ...result, offer: { ...result.offer, learnWant: visitor.visitorKey } };
  }
  const open = state.trades.find((entry) => entry.tradeId === action.tradeId);
  const { personaId } = visitor;
  // An offer between two growers is no visitor's business.
  if (open === undefined || !(isVisitorTradeOffer(open) || "toPersonaId" in open))
    return refuse("unknown-offer", "There is no such open offer.");
  if (action.kind === "trade-withdraw")
    return isVisitorTradeOffer(open) && open.personaId === personaId
      ? { action: "trade-withdraw", personaId, tradeId: open.tradeId }
      : refuse("not-yours", "Only the one who made an offer may withdraw it.");
  if (counterpartyOf(open) !== personaId || !("toPersonaId" in open))
    return refuse("not-yours", "That offer is not made to you.");
  if (action.kind === "trade-decline")
    return { action: "trade-decline", personaId, tradeId: open.tradeId };
  if (!isVisitorTradeOffer(open) && dealRefused(policy, state, open.actorId, personaId))
    return refuse("policy-denied", "They are no longer willing to trade with you.");
  return accept(policy, state, visitor, open);
}

/**
 * Decide one visitor trade action; on success return the fact and the state after applying it. It
 * reads no clock and no random stream.
 */
export function decideVisitorTrade(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  visitor: TradeVisitor,
  action: VisitorTradeAction,
): VisitorTradeDecision {
  const decided = decide(policy, state, visitor, action);
  if ("ok" in decided) return decided;
  return { ok: true, fact: decided, state: applyVisitorTradeFact(state, decided) };
}

function fail(field: string, message: string): never {
  throw new DomainValidationError(`fact.${field}`, message);
}

/** Runs the `resource.transferred` reducer on an unjournaled event built from the transfer. */
function applyTransfer(
  state: WorldState,
  personaId: string,
  transfer: ContainmentPayload<"resource.transfer">,
): WorldState {
  const { schemaVersion: _version, ...payload } = transfer;
  return reduceWorldEvent(state, {
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    partitionId: state.partitionId,
    simulationTime: state.simulationTime,
    attribution: {
      personaId,
      effectiveActorId: personaId,
      causalRootActionId: "visitor-trade",
      authorityDecisionId: "visitor-trade",
    },
    policyVersions: {},
    schemaVersion: 1,
    type: "resource.transferred",
    payload,
  } as WorldEvent);
}

/**
 * Apply a recorded visitor trade fact without policy. Revision and simulation time are unchanged:
 * the fact is not a journal event. Throws `DomainValidationError` at `fact...` when it cannot apply.
 */
export function applyVisitorTradeFact(state: WorldState, fact: VisitorTradeFact): WorldState {
  const trades = state.trades;
  if (trades === undefined) fail("action", "the world has no trading");
  if (fact.action === "trade-offer") {
    if (fact.offer.personaId !== fact.personaId) fail("offer.personaId", "not the offerer");
    if (trades.some((entry) => entry.tradeId === fact.offer.tradeId))
      fail("offer.tradeId", "duplicate offer");
    try {
      return createWorldState({
        ...state,
        trades: withTrade(trades, fact.offer, state.simulationTime, fact.durationMs),
      });
    } catch (error) {
      if (error instanceof DomainValidationError) fail("offer", error.message);
      throw error;
    }
  }
  const open = trades.find((entry) => entry.tradeId === fact.tradeId);
  if (open === undefined) fail("tradeId", "unknown offer");
  const party =
    fact.action !== "trade-withdraw"
      ? counterpartyOf(open)
      : isVisitorTradeOffer(open)
        ? open.personaId
        : undefined;
  if (party !== fact.personaId || (fact.action !== "trade-withdraw" && !("toPersonaId" in open)))
    fail("personaId", "not a party to the offer");
  let next = state;
  if (fact.action === "trade-accept") {
    try {
      const { give, want, receiveObjectId } = open;
      if (fact.moves !== undefined) next = applyTradeMoves(next, fact.moves);
      else if (
        !isTradeAmount(give) ||
        !isTradeAmount(want) ||
        receiveObjectId === undefined ||
        fact.receiveObjectId === undefined
      )
        fail("moves", "nothing moves");
      else
        for (const transfer of tradeTransfers(give, want, receiveObjectId, fact.receiveObjectId))
          next = applyTransfer(next, fact.personaId, transfer);
    } catch (error) {
      if (error instanceof DomainValidationError) fail("action", error.message);
      throw error;
    }
  }
  return createWorldState({
    ...next,
    trades: trades.filter((entry) => entry !== open),
    revision: state.revision,
    simulationTime: state.simulationTime,
  });
}

const tradeActs: WorldActs = {
  refuses: (...asked) => tradeRefusal(...asked)?.path,
  acts: {
    "trade.offer": {
      scope: offerScope,
      emits: ["trade.offered"],
      run: ({ payload, emit, input }) => {
        const { schemaVersion: _version, ...offer } = payload as TradeOfferPayload;
        emit({
          type: "trade.offered",
          payload: { ...offer, durationMs: tradeLimits(input.pack.pack.policy).durationMs },
        });
      },
    },
    "trade.withdraw": {
      scope: offerScope,
      emits: ["trade.withdrawn"],
      run: ({ payload, emit }) => {
        emit({ type: "trade.withdrawn", payload: withoutVersion(payload) });
      },
    },
    "trade.decline": {
      scope: offerScope,
      emits: ["trade.declined"],
      run: ({ state, payload, emit }) => {
        const { tradeId, actorId } = payload as TradeDeclinePayload;
        const open = state.trades!.find((entry) => entry.tradeId === tradeId)!;
        emit({ type: "trade.declined", payload: { tradeId, actorId, ...offererOf(open) } });
      },
    },
    "trade.accept": {
      scope: acceptScope,
      emits: ["trade.settled"],
      bringsDecisionsForward: true,
      run: ({ state, input, payload, emit, find }) => {
        const p = payload as TradeAcceptPayload;
        const open = state.trades!.find((entry) => entry.tradeId === p.tradeId)!;
        const { tradeId, actorId, receiveObjectId } = p;
        const { policy } = input.pack.pack;
        const moves = settlement(policy, state, open, receiveObjectId, find(actorId).spaceId);
        if (moves === undefined) throw new RangeError("an accepted trade settles");
        const settled = { tradeId, actorId, ...offererOf(open) };
        const into = receiveObjectId === undefined ? {} : { receiveObjectId };
        emit({ type: "trade.settled", payload: { ...settled, ...into, moves } });
      },
    },
  },
  checks: [
    {
      order: 80,
      register: ({ preconditions }) =>
        preconditions.register({
          name: "trades.state-matches-policy",
          version: 1,
          readsPolicy: true,
          check: ({ state, input }) => tradeDisagreement(input.pack.pack.policy, state),
        }),
    },
    {
      order: 90,
      register: ({ registerPre }) =>
        [
          "trade.actor",
          "trade.holder",
          "trade.offer",
          "trade.quantity",
          "trade.reach",
          "trade.trading",
        ].map((name) =>
          registerPre(name, ({ state, payload, input, command }) => {
            const refused = tradeRefusal(
              state,
              input.pack.pack.policy,
              command.type,
              payload,
              // A declared process's transfer is re-checked without an attribution.
              (input.attribution as { effectiveActorId?: string } | undefined)?.effectiveActorId,
              input.people,
            );
            return refused?.check === `${name}@1` ? refused.path : undefined;
          }),
        ),
    },
    {
      order: 100,
      register: ({ invariants }) =>
        invariants.register({
          name: "trades.journaled",
          version: 1,
          readsPolicy: true,
          check: ({ initial, state, events }) => tradeJournalDisagreement(initial, state, events),
        }),
    },
  ],
};

declare module "../family.js" {
  interface VisitorFamilies {
    trades: true;
  }
}

export const tradesFamily: VisitorFamily<"trades"> = {
  id: "trades",
  lengths: {
    "trade-offer": 60_000,
    "trade-accept": 60_000,
    "trade-decline": 60_000,
    "trade-withdraw": 60_000,
  },
  world: tradeActs,
};
