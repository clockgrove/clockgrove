import {
  type ContainmentPayload,
  createWorldState,
  DomainValidationError,
  isVisitorTradeOffer,
  MAX_OPEN_TRADES,
  MAX_VISITOR_OFFERS,
  reduceWorldEvent,
  type TradeOffer,
  type VisitorTradeFact,
  type VisitorTradeOffer,
  visitorTradeHolder,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
  withTrade,
} from "@clockgrove/domain";
import { carriedHolder, heldBy, transferAvailablePath, transferBatchPath } from "./world.js";

type Kind = "food" | "water";

/** What a visitor asks of a trade ([trades](../../domain/docs/trades.md#visitor-offers)). */
export type VisitorTradeAction =
  | {
      readonly kind: "trade-offer";
      /** A grower's actor id or another visitor's persona id. */
      readonly to: string;
      readonly give: Kind;
      readonly giveQuantity: number;
      readonly want: Kind;
      readonly wantQuantity: number;
    }
  | {
      readonly kind: "trade-accept" | "trade-decline" | "trade-withdraw";
      readonly tradeId: string;
    };

export interface TradeVisitor {
  readonly personaId: string;
  readonly spaceId: string;
  /**
   * Whom this visitor names as `to`, undefined when they know no one by it. Without it, `to` is
   * canonical.
   */
  readonly partyOf?: (operand: string) => string | undefined;
}

export type VisitorTradeRefusalCode =
  | "no-trading"
  | "no-plot"
  | "not-here"
  | "invalid-quantity"
  | "unknown-party"
  | "offers-full"
  | "unknown-offer"
  | "not-yours"
  | "out-of-reach"
  | "short"
  | "full";

export type VisitorTradeDecision =
  | { readonly ok: true; readonly fact: VisitorTradeFact; readonly state: WorldState }
  | { readonly ok: false; readonly code: VisitorTradeRefusalCode; readonly reason: string };

type Refusal = Extract<VisitorTradeDecision, { ok: false }>;

function refuse(code: VisitorTradeRefusalCode, reason: string): Refusal {
  return { ok: false, code, reason };
}

const NO_PLOT = refuse(
  "no-plot",
  "You hold no plot, so you have no can or basket to trade from; claim one first.",
);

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
  return entity?.needs !== undefined && active(entity) ? entity : undefined;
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
  const give = visitorTradeHolder(policy, state, personaId, action.give);
  const receive = visitorTradeHolder(policy, state, personaId, action.want);
  if (give === undefined || receive === undefined) return NO_PLOT;
  if (visitor.spaceId !== give.spaceId)
    return refuse("not-here", `You must be where ${give.plot.name} grows to trade.`);
  if (!wholeNumber(action.giveQuantity) || !wholeNumber(action.wantQuantity))
    return refuse("invalid-quantity", "Give and ask for whole numbers of at least one.");
  if ((entityOf(state, give.objectId)?.resource?.quantity ?? 0) < action.giveQuantity)
    return refuse("short", `You have less than ${action.giveQuantity} ${action.give} to give.`);
  const unknown = refuse(
    "unknown-party",
    "Offer to a grower here, or to another visitor who holds a plot here.",
  );
  const party = visitor.partyOf === undefined ? action.to : visitor.partyOf(action.to);
  if (party === undefined) return unknown;
  let to: { toActorId: string } | { toPersonaId: string };
  let wantObjectId: string | undefined;
  if (grower(state, party) !== undefined) {
    if (entityOf(state, party)!.spaceId !== give.spaceId) return unknown;
    to = { toActorId: party };
    wantObjectId = carriedHolder(state, party, action.want);
  } else {
    const theirs = visitorTradeHolder(policy, state, party, action.want);
    if (party === personaId || theirs === undefined || theirs.spaceId !== give.spaceId)
      return unknown;
    to = { toPersonaId: party };
    wantObjectId = theirs.objectId;
  }
  if (wantObjectId === undefined)
    return refuse("unknown-party", `They carry nothing that holds ${action.want}.`);
  const tradeId = `visitor-offer-${state.revision + 1n}`;
  const mine = state.trades!.filter(
    (entry) => isVisitorTradeOffer(entry) && entry.personaId === personaId,
  ).length;
  if (mine >= MAX_VISITOR_OFFERS)
    return refuse(
      "offers-full",
      `You already have ${MAX_VISITOR_OFFERS} open offers; withdraw one first.`,
    );
  if (
    state.trades!.some((entry) => entry.tradeId === tradeId) ||
    state.trades!.length >= MAX_OPEN_TRADES
  )
    return refuse(
      "offers-full",
      `${MAX_OPEN_TRADES} offers are already open, the most a world may hold.`,
    );
  return {
    action: "trade-offer",
    personaId,
    offer: {
      tradeId,
      personaId,
      give: { objectId: give.objectId, kind: action.give, quantity: action.giveQuantity },
      receiveObjectId: receive.objectId,
      ...to,
      want: { objectId: wantObjectId, kind: action.want, quantity: action.wantQuantity },
    } as VisitorTradeOffer,
  };
}

/** The two transfers that settle `open` when the counterparty receives into `receiveObjectId`. */
function transfers(
  open: TradeOffer,
  receiveObjectId: string,
): readonly ContainmentPayload<"resource.transfer">[] {
  return [
    {
      schemaVersion: 1,
      fromObjectId: open.give.objectId,
      toObjectId: receiveObjectId,
      kind: open.give.kind,
      quantity: open.give.quantity,
    },
    {
      schemaVersion: 1,
      fromObjectId: open.want.objectId,
      toObjectId: open.receiveObjectId,
      kind: open.want.kind,
      quantity: open.want.quantity,
    },
  ] as ContainmentPayload<"resource.transfer">[];
}

function accept(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  visitor: TradeVisitor,
  open: TradeOffer & { toPersonaId: string },
): VisitorTradeFact | Refusal {
  const { personaId } = visitor;
  const mine = visitorTradeHolder(policy, state, personaId, open.want.kind);
  const receive = visitorTradeHolder(policy, state, personaId, open.give.kind);
  if (mine === undefined || receive === undefined) return NO_PLOT;
  if (visitor.spaceId !== mine.spaceId)
    return refuse("not-here", `You must be where ${mine.plot.name} grows to trade.`);
  // Both sides are checked again now: a visitor's goods must still be its plot's, in place, and a
  // grower's still carried.
  if (!isVisitorTradeOffer(open) && grower(state, open.actorId)?.movement?.status === "active")
    return refuse("out-of-reach", "They are out walking; accept when they stop.");
  const holder = (kind: Kind, objectId: string) =>
    isVisitorTradeOffer(open)
      ? visitorTradeHolder(policy, state, open.personaId, kind)
      : grower(state, open.actorId) && heldBy(state, objectId, open.actorId);
  const give = holder(open.give.kind, open.give.objectId);
  const theirs = holder(open.want.kind, open.receiveObjectId);
  if (
    give?.objectId !== open.give.objectId ||
    theirs?.objectId !== open.receiveObjectId ||
    mine.objectId !== open.want.objectId
  )
    return refuse("short", "The goods this offer names are no longer where they were.");
  if (give.spaceId !== mine.spaceId)
    return refuse("out-of-reach", "They are not where your plot grows.");
  const [outward, back] = transfers(open, receive.objectId) as [
    ContainmentPayload<"resource.transfer">,
    ContainmentPayload<"resource.transfer">,
  ];
  if (transferAvailablePath(state, outward) !== undefined)
    return refuse("short", `They no longer have ${open.give.quantity} ${open.give.kind} to give.`);
  if (transferAvailablePath(state, back) !== undefined)
    return refuse("short", `You no longer have ${open.want.quantity} ${open.want.kind} to give.`);
  if (transferBatchPath(state, outward) !== undefined)
    return refuse("full", `Your ${open.give.kind} cannot take that now.`);
  const moved = applyTransfer(state, personaId, outward);
  if (
    transferBatchPath(moved, back) !== undefined ||
    transferAvailablePath(moved, back) !== undefined
  )
    return refuse("full", `Their ${open.want.kind} cannot take that now.`);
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
  if (action.kind === "trade-offer") return offer(policy, state, visitor, action);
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
  return action.kind === "trade-decline"
    ? { action: "trade-decline", personaId, tradeId: open.tradeId }
    : accept(policy, state, visitor, open);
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
      return createWorldState({ ...state, trades: withTrade(trades, fact.offer) });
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
      for (const transfer of transfers(open, fact.receiveObjectId))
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
