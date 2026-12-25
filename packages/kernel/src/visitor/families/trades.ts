import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  type AmountChange,
  amountKind,
  type ContainmentPayload,
  createWorldState,
  DomainValidationError,
  isBuiltInKind,
  isVisitorTradeOffer,
  MAX_OPEN_TRADES,
  MAX_VISITOR_OFFERS,
  passedAlong,
  reduceWorldEvent,
  type TradeAcceptPayload,
  type TradeDeclinePayload,
  type TradeOffer,
  type TradeOfferPayload,
  tradeDisagreement,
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
import { withoutVersion } from "../../world/events.js";
import { executing } from "../../world/executing.js";
import type { WorldSemanticEvent } from "../../world/input.js";
import { carriedHolder, heldBy, active as stillThere } from "../../world/things.js";
import { transferAvailablePath, transferBatchPath } from "../../world/transfers.js";
import {
  amountDecision,
  canCarry,
  type HandMove,
  heldAmounts,
  loosens,
  partFor,
  type VisitorAmountDecision,
} from "../amounts.js";
import type { VisitorFamily } from "../family.js";
import { keptFromTrade } from "../owning.js";
import { givingDenial, type InstalledMap, type MobilityState } from "../possessions.js";

function offererOf(open: TradeOffer) {
  return isVisitorTradeOffer(open)
    ? { offererPersonaId: open.personaId }
    : { offererActorId: open.actorId as ObjectId };
}
/** The two ordinary transfers that settle `open` when its counterpart receives into `receiveObjectId`. */
function tradeTransfers(
  open: TradeOffer,
  receiveObjectId: string,
): readonly [ContainmentPayload<"resource.transfer">, ContainmentPayload<"resource.transfer">] {
  return [
    {
      schemaVersion: 1 as const,
      fromObjectId: open.give.objectId,
      toObjectId: receiveObjectId,
      kind: open.give.kind,
      quantity: open.give.quantity,
    },
    {
      schemaVersion: 1 as const,
      fromObjectId: open.want.objectId,
      toObjectId: open.receiveObjectId,
      kind: open.want.kind,
      quantity: open.want.quantity,
    },
  ];
}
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
    entities: state.entities.map((entity) =>
      delta(entity.objectId) === 0
        ? entity
        : {
            ...entity,
            resource: {
              ...entity.resource!,
              quantity: entity.resource!.quantity + delta(entity.objectId),
            },
          },
    ),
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
    return entity?.needs !== undefined && stillThere(entity) && entity.movement?.status !== "active"
      ? entity
      : undefined;
  };
  const holds = (objectId: string, ownerId: string, kind: string) =>
    !state.ecology?.plants.some((plant) => plant.objectId === objectId) &&
    heldBy(state, objectId, ownerId)?.resource?.kind === kind;
  const p = payload as TradeOfferPayload &
    TradeAcceptPayload & { readonly toActorId?: string; readonly toPersonaId?: string };
  const actor = trader(p.actorId);
  if (actor === undefined) return refuse("payload.actorId", "actor");
  if (effectiveActorId !== p.actorId) return refuse("attribution.effectiveActorId", "actor");
  if (type === "trade.offer") {
    if (state.trades.some((entry) => entry.tradeId === p.tradeId))
      return refuse("payload.tradeId", "offer");
    if (state.trades.length >= MAX_OPEN_TRADES) return refuse("state.trades", "offer");
    const { toActorId, toPersonaId } = p;
    const counterpart = state.entities.find((entry) => entry.objectId === toActorId);
    const theirs =
      toPersonaId === undefined
        ? undefined
        : visitorTradeHolder(policy, state, toPersonaId, p.want.kind);
    if (toPersonaId !== undefined) {
      if (theirs === undefined) return refuse("payload.toPersonaId", "actor");
    } else if (
      toActorId === p.actorId ||
      counterpart?.needs === undefined ||
      !stillThere(counterpart)
    )
      return refuse("payload.toActorId", "actor");
    if (!holds(p.give.objectId, p.actorId, p.give.kind))
      return refuse("payload.give.objectId", "holder");
    if (!holds(p.receiveObjectId, p.actorId, p.want.kind))
      return refuse("payload.receiveObjectId", "holder");
    if (
      theirs === undefined
        ? !holds(p.want.objectId, toActorId!, p.want.kind)
        : theirs.objectId !== p.want.objectId
    )
      return refuse("payload.want.objectId", "holder");
    return heldBy(state, p.give.objectId, p.actorId)!.resource!.quantity < p.give.quantity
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
  if (isVisitorTradeOffer(open)) {
    // A visitor's goods are its plot's can and basket, still in place, where its plot grows.
    const give = visitorTradeHolder(policy, state, open.personaId, open.give.kind);
    const receive = visitorTradeHolder(policy, state, open.personaId, open.want.kind);
    if (give?.objectId !== open.give.objectId) return refuse(`${at}.give.objectId`, "holder");
    if (receive?.objectId !== open.receiveObjectId)
      return refuse(`${at}.receiveObjectId`, "holder");
    if (give.spaceId !== actor.spaceId) return refuse("payload.actorId", "reach");
  } else {
    const offerer = trader(open.actorId);
    if (offerer === undefined) return refuse(`${at}.actorId`, "actor");
    if (offerer.spaceId !== actor.spaceId) return refuse("payload.actorId", "reach");
    if (!holds(open.give.objectId, open.actorId, open.give.kind))
      return refuse(`${at}.give.objectId`, "holder");
    if (!holds(open.receiveObjectId, open.actorId, open.want.kind))
      return refuse(`${at}.receiveObjectId`, "holder");
  }
  if (!holds(open.want.objectId, p.actorId, open.want.kind))
    return refuse(`${at}.want.objectId`, "holder");
  if (!holds(p.receiveObjectId, p.actorId, open.give.kind))
    return refuse("payload.receiveObjectId", "holder");
  const [give, want] = tradeTransfers(open, p.receiveObjectId);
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
  return transferAvailablePath(moved, want) === undefined
    ? undefined
    : refuse(`${at}.want.quantity`, "quantity");
}
/**
 * `trades.journaled@1`: every trade event was allowed where it was journaled, and a settlement
 * follows exactly the two transfers its offer and receiving holder name.
 */
function tradeJournalDisagreement(
  initial: WorldState,
  final: WorldState,
  events: readonly WorldSemanticEvent[],
): string | undefined {
  const policy = executing.policy;
  // A lapse drops the offers over the plot it ends.
  const relevant = events.some(
    (event) => event.type.startsWith("trade.") || event.type === "claim.lapsed",
  );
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
  const states: WorldState[] = [];
  let state = initial;
  for (const [index, event] of events.entries()) {
    states.push(state);
    const actor = event.attribution.effectiveActorId;
    let problem: string | undefined;
    if (event.type === "trade.offered" || event.type === "trade.withdrawn") {
      const type = event.type === "trade.offered" ? "trade.offer" : "trade.withdraw";
      const command = { schemaVersion: 1, ...event.payload };
      problem = tradeRefusal(state, policy, type, command, actor)?.path;
    } else if (event.type === "trade.declined") {
      const { tradeId, actorId, ...offerer } = event.payload;
      const open = state.trades?.find((entry) => entry.tradeId === tradeId);
      const command = { schemaVersion: 1, tradeId, actorId };
      problem = tradeRefusal(state, policy, "trade.decline", command, actor)?.path;
      if (open === undefined || canonicalSerialize(offererOf(open)) !== canonicalSerialize(offerer))
        problem ??= "payload.tradeId";
    } else if (event.type === "trade.settled") {
      const start = states[index - 2];
      const open = start?.trades?.find((entry) => entry.tradeId === event.payload.tradeId);
      const { tradeId, actorId, receiveObjectId } = event.payload;
      const accepted = { tradeId, actorId, receiveObjectId };
      const offerer =
        "offererActorId" in event.payload
          ? event.payload.offererActorId
          : event.payload.offererPersonaId;
      problem =
        start === undefined ||
        open === undefined ||
        (isVisitorTradeOffer(open) ? open.personaId : open.actorId) !== offerer
          ? "payload.tradeId"
          : tradeRefusal(start, policy, "trade.accept", { schemaVersion: 1, ...accepted }, actor)
              ?.path;
      const expected = open === undefined ? [] : tradeTransfers(open, accepted.receiveObjectId);
      for (const [offset, transfer] of expected.entries()) {
        const journaled = events[index - 2 + offset]!;
        if (
          journaled.type !== "resource.transferred" ||
          canonicalSerialize(journaled.attribution) !== canonicalSerialize(event.attribution) ||
          canonicalSerialize(journaled.payload) !== canonicalSerialize(withoutVersion(transfer))
        )
          problem ??= "type";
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
      /** Food or water from the visitor's plot, or a declared kind from their hands. */
      readonly give: string;
      readonly giveQuantity: number;
      readonly want: string;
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
  /** The map their hands move and are weighed by, and who holds what: read for a declared kind alone. */
  readonly policy?: InstalledMap;
  readonly roles?: readonly string[];
  readonly current?: MobilityState;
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
  | HandsTrade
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
  if (!isBuiltInKind(action.give) || !isBuiltInKind(action.want))
    return offerFromHands(policy, state, visitor, action);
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
  return offered(state, personaId, action, to, {
    give: give.objectId,
    receive: receive.objectId,
    want: wantObjectId,
  });
}

/** The offer as it stands open, once both sides of it are known to be there. */
function offered(
  state: WorldState,
  personaId: string,
  action: Extract<VisitorTradeAction, { kind: "trade-offer" }>,
  to: { readonly toActorId: string } | { readonly toPersonaId: string },
  things: { readonly give: string; readonly receive: string; readonly want: string },
): VisitorTradeFact | Refusal {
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
      give: { objectId: things.give, kind: action.give, quantity: action.giveQuantity },
      receiveObjectId: things.receive,
      ...to,
      want: { objectId: things.want, kind: action.want, quantity: action.wantQuantity },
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

/** An accepted trade of declared kinds, which changes what is in both visitors' hands. */
type HandsTrade = Extract<VisitorAmountDecision, { ok: true }>;

/** Where an offer says a declared kind is received: no one thing, but the offerer's hands. */
const HANDS = "hands";

/**
 * What `personaId` has of `kind` to trade: their plot's food or water, or what is in their hands, the
 * most of it unless an offer named `objectId`.
 */
function goods(
  policy: WorldBehaviorPolicy,
  current: MobilityState,
  personaId: string,
  kind: string,
  objectId?: string,
): { readonly objectId: string; readonly spaceId: string; readonly count: number } | undefined {
  const plot = visitorTradeHolder(policy, current.state, personaId, kind);
  const entity = isBuiltInKind(kind)
    ? plot && entityOf(current.state, plot.objectId)
    : heldAmounts(current, personaId, kind).find(
        (held) => (objectId ?? held.objectId) === held.objectId,
      );
  if (entity === undefined || (objectId ?? entity.objectId) !== entity.objectId) return undefined;
  return {
    objectId: entity.objectId,
    spaceId: plot?.spaceId ?? entity.spaceId,
    count: entity.resource?.quantity ?? 0,
  };
}

function offerFromHands(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  {
    personaId,
    spaceId,
    policy: map,
    roles = [],
    current = { state, possessions: [] },
    partyOf = (operand) => operand,
  }: TradeVisitor,
  action: Extract<VisitorTradeAction, { kind: "trade-offer" }>,
): VisitorTradeFact | Refusal {
  for (const kind of [action.give, action.want])
    if (!isBuiltInKind(kind) && amountKind(policy, kind) === undefined)
      return refuse("unknown-kind", `Nobody here knows what ${kind} is.`);
  if (!wholeNumber(action.giveQuantity) || !wholeNumber(action.wantQuantity))
    return refuse("invalid-quantity", "Give and ask for whole numbers of at least one.");
  const me = { kind: "persona", personaId: personaId as WorldPersonaId } as const;
  const mine = goods(policy, current, personaId, action.give);
  const receive = isBuiltInKind(action.want)
    ? visitorTradeHolder(policy, state, personaId, action.want)?.objectId
    : HANDS;
  if (receive === undefined || (mine === undefined && isBuiltInKind(action.give))) return NO_PLOT;
  if (mine === undefined || mine.count < action.giveQuantity)
    return refuse("short", `You have less than ${action.giveQuantity} ${action.give} to give.`);
  if (mine.spaceId !== spaceId) return refuse("not-here", "What you offer is not here.");
  if (amountKind(policy, action.give)?.splits === false && mine.count !== action.giveQuantity)
    return refuse("invalid-quantity", `The ${action.give} go all together or not at all.`);
  const party = partyOf(action.to);
  if (
    party !== undefined &&
    !isBuiltInKind(action.give) &&
    keptFromTrade(map, state, mine.objectId, me, {
      kind: "persona",
      personaId: party as WorldPersonaId,
    })
  )
    return refuse(
      "not-yours",
      `The ${action.give} you hold is another's, who has not said you may.`,
    );
  const unknown = refuse("unknown-party", `Nobody of that name here has ${action.want} to trade.`);
  if (party === undefined) return unknown;
  if (grower(state, party) !== undefined)
    return refuse("unknown-party", "They trade only food and water; hand them what you have.");
  // Only now are the offerer's roles known; whoever accepts asks again for the rest.
  const denied =
    map &&
    !isBuiltInKind(action.give) &&
    givingDenial(
      map,
      state,
      {
        personaId: personaId as WorldPersonaId,
        spaceId: spaceId as SpaceId,
        roles,
        presentPersonas: [],
      },
      mine.objectId as ObjectId,
      party as WorldPersonaId,
    );
  if (denied) return refuse("policy-denied", denied);
  const theirs = party === personaId ? undefined : goods(policy, current, party, action.want);
  if (theirs === undefined || theirs.spaceId !== spaceId) return unknown;
  return offered(
    state,
    personaId,
    action,
    { toPersonaId: party },
    { give: mine.objectId, receive, want: theirs.objectId },
  );
}

/** Settles an offer in which a declared kind changes hands: all of a thing, or a new part of it. */
function acceptFromHands(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  {
    personaId,
    spaceId,
    policy: map,
    roles = [],
    current = { state, possessions: [] },
  }: TradeVisitor,
  open: VisitorTradeOffer & { toPersonaId: string },
): HandsTrade | Refusal {
  const changes: AmountChange[] = [];
  const hands: HandMove[] = [];
  const givers: { readonly objectId: ObjectId; readonly from: string; readonly to: string }[] = [];
  const moved = refuse("short", "The goods this offer names are no longer where they were.");
  const persona = (id: string) => ({ kind: "persona", personaId: id as WorldPersonaId }) as const;
  // Each gives what they hold as in any gift; of the offerer, who is not acting, no role is known.
  const denial = (at: WorldState, objectId: ObjectId, from: string, to: string) => {
    if (map === undefined) return undefined;
    const giver = {
      personaId: from as WorldPersonaId,
      spaceId: spaceId as SpaceId,
      roles: from === personaId ? roles : [],
      presentPersonas: [],
    };
    const denied = givingDenial(map, at, giver, objectId, to as WorldPersonaId);
    return denied && refuse("policy-denied", denied);
  };
  for (const [side, from, to] of [
    [open.give, open.personaId, personaId],
    [open.want, personaId, open.personaId],
  ] as const) {
    const { kind, quantity } = side;
    const short = refuse(
      "short",
      from === personaId
        ? `You no longer have ${quantity} ${kind} to give.`
        : `They no longer have ${quantity} ${kind} to give.`,
    );
    const source = goods(policy, current, from, kind, side.objectId);
    if (!source) return moved;
    if (source.count < quantity) return short;
    if (source.spaceId !== spaceId)
      return refuse("out-of-reach", "They and what they trade are no longer here.");
    if (isBuiltInKind(kind)) {
      const into = visitorTradeHolder(policy, state, to, kind);
      if (into === undefined)
        return to === personaId ? NO_PLOT : refuse("full", `They have nowhere to put the ${kind}.`);
      if (to === open.personaId && into.objectId !== open.receiveObjectId) return moved;
      if (into.spaceId !== spaceId)
        return refuse("out-of-reach", "Their plot and yours are in different places.");
      const payload = {
        fromObjectId: source.objectId as ObjectId,
        toObjectId: into.objectId as ObjectId,
        kind,
        quantity,
      };
      const transfer = { schemaVersion: 1 as const, ...payload };
      if (transferAvailablePath(state, transfer) ?? transferBatchPath(state, transfer))
        return refuse("full", `The ${kind} cannot go there now.`);
      changes.push({ type: "resource.transferred", payload });
      continue;
    }
    const held = entityOf(state, source.objectId)!;
    if (keptFromTrade(map, state, held.objectId, persona(from), persona(to)))
      return refuse(
        "not-yours",
        from === personaId
          ? `The ${kind} you hold is another's, who has not said you may.`
          : `The ${kind} is not theirs to trade.`,
      );
    // What may not be given is not divided either, or a part of it would get around the rule.
    const kept = denial(state, held.objectId, from, to);
    if (kept) return kept;
    // Each side's part is made from the state both agreed on, so it needs an id and room of its own.
    const parts = changes.filter(({ type }) => type === "amount.divided").length;
    const part = partFor(policy, state, held, quantity, parts);
    if (!part.ok) return refuse("short", part.reason);
    changes.push(...part.changes);
    givers.push({ objectId: part.objectId, from, to });
    hands.push(
      to === personaId
        ? { kind: "pickup", objectId: part.objectId }
        : {
            kind: "give",
            objectId: part.objectId,
            recipient: { kind: "persona", personaId: to as WorldPersonaId },
          },
    );
  }
  const settling = { personaId, changes, tradeId: open.tradeId };
  const settled = amountDecision(current, settling, hands).state;
  // What was each side's own is the other's now, by the trade.
  const passes = givers.flatMap(({ objectId, from, to }) =>
    passedAlong(settled, policy.ownership, objectId, persona(from), persona(to), "trade"),
  );
  const fact = { ...settling, ...(passes.length > 0 && { passes }) };
  const decision = amountDecision(current, fact, hands);
  if (map !== undefined) {
    if (loosens(map, state, changes))
      return refuse("policy-denied", "Those must stay where they are.");
    // A part has the archetype its kind declares, which may have a rule of its own.
    for (const { objectId, from, to } of givers) {
      const denied = denial(settled, objectId, from, to);
      if (denied) return denied;
    }
  }
  const given = new Set(hands.map(({ objectId }) => objectId));
  const after = {
    state: decision.state,
    possessions: [
      ...current.possessions.filter(({ objectId }) => !given.has(objectId)),
      ...hands.map((move) => ({
        objectId: move.objectId,
        holder:
          move.kind === "give"
            ? move.recipient
            : { kind: "persona" as const, personaId: personaId as WorldPersonaId },
      })),
    ],
  };
  for (const id of [personaId, open.personaId])
    if (map !== undefined && !canCarry(map, after, id as WorldPersonaId))
      return refuse(
        "too-much",
        id === personaId
          ? "That would be more than you can carry."
          : "That would be more than they can carry.",
      );
  return decision;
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
  const holder = (kind: string, objectId: string) =>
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
    return refuse("not-yours", `The ${open.give.kind} is not theirs to trade.`);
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
): VisitorTradeFact | HandsTrade | Refusal {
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
  if (action.kind === "trade-decline")
    return { action: "trade-decline", personaId, tradeId: open.tradeId };
  // A grower's offer is of food and water alone; a visitor's may be of what is in their hands.
  return isVisitorTradeOffer(open) &&
    !(isBuiltInKind(open.give.kind) && isBuiltInKind(open.want.kind))
    ? acceptFromHands(policy, state, visitor, open)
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

const tradeActs: WorldActs = {
  refuses: (...asked) => tradeRefusal(...asked)?.path,
  acts: {
    "trade.offer": {
      scope: offerScope,
      emits: ["trade.offered"],
      run: ({ payload, emit }) => {
        emit({ type: "trade.offered", payload: withoutVersion(payload) });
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
      emits: ["resource.transferred", "trade.settled"],
      bringsDecisionsForward: true,
      run: ({ state, payload, emit }) => {
        const p = payload as TradeAcceptPayload;
        const open = state.trades!.find((entry) => entry.tradeId === p.tradeId)!;
        for (const transfer of tradeTransfers(open, p.receiveObjectId))
          emit({ type: "resource.transferred", payload: withoutVersion(transfer) });
        emit({
          type: "trade.settled",
          payload: {
            tradeId: p.tradeId,
            actorId: p.actorId,
            ...offererOf(open),
            receiveObjectId: p.receiveObjectId,
          },
        });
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
