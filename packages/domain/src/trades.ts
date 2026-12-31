// package-export: *

import type { ObjectId, SimTimeMs, WorldPersonaId } from "@clockgrove/contracts";
import { z } from "zod";
import { type AmountChange, amountChangeSchema, changeAmounts, isBuiltInKind } from "./amounts.js";
import { materialQuantitySchema, resourceKindSchema } from "./components/catalog/index.js";
import { findEntity, withEntities } from "./entity-list.js";
import { EnvironmentValidationError } from "./environment/environment.js";
import { refuse } from "./faults.js";
import {
  applyOwnershipPass,
  isOwnershipPass,
  type OwnershipPass,
  sameOwner,
  withInside,
} from "./ownership.js";
import { openPlotHolderInPlace, type PlotDeclaration } from "./plots.js";
import { carriedFrom, type Holder, holderSchema, visitorKey } from "./visitor-body.js";
import type { WorldBehaviorPolicy, WorldState } from "./world.js";

/** Bound the sorted state and its validation scan even for a large market. */
export const MAX_OPEN_TRADES = 16_384;
/** One simulation day in worlds with no day cycle. */
export const OFFER_STANDS_MS = 86_400_000n;
const name = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const amountSide = z.strictObject({
  objectId: name,
  kind: resourceKindSchema,
  quantity: materialQuantitySchema.refine((value) => value > 0),
});
/** Some of an amount, or a whole thing with all that is in it. */
const side = z.union([amountSide, z.strictObject({ objectId: name })]);
const actorFields = {
  tradeId: name,
  actorId: name,
  give: side,
  receiveObjectId: name.optional(),
  want: side,
};
const visitorFields = {
  // A shared persona has several private sets of discoveries. Remember who made this offer.
  learnWant: z.string().min(1).optional(),
  tradeId: name,
  personaId: name,
  give: side,
  receiveObjectId: name.optional(),
  want: side,
};
/** A resident's offer, to another (`toActorId`) or to a visitor (`toPersonaId`). */
const actorOffers = [
  z.strictObject({ ...actorFields, toActorId: name }),
  z.strictObject({ ...actorFields, toPersonaId: name }),
] as const;
/** A visitor's offer, to a resident (`toActorId`) or to another visitor (`toPersonaId`). */
const visitorOffers = [
  z.strictObject({ ...visitorFields, toActorId: name }),
  z.strictObject({ ...visitorFields, toPersonaId: name }),
] as const;
const visitorOffer = z.union(visitorOffers);
const deadline = z.bigint().min(0n);
const capacity = z.int().positive().max(MAX_OPEN_TRADES);
const deliveryGoods = z.union([
  z.strictObject({ objectId: name }),
  amountSide.omit({ objectId: true }),
]);
const deliveryRule = z.strictObject({
  actorId: name,
  role: z.enum(["debtor", "creditor"]),
  promised: deliveryGoods,
  inReturn: deliveryGoods.optional(),
  storeId: name.optional(),
  minTrust: z.int().min(0).max(10000),
  maxTermMs: z.int().positive(),
});
const policySchema = z.strictObject({
  schemaVersion: z.literal(1),
  offerDurationMs: z.int().positive().optional(),
  maxOpenOffers: capacity.optional(),
  deliveryRules: z.array(deliveryRule).max(MAX_OPEN_TRADES).optional(),
  maxPlayerOffers: capacity.optional(),
});

// A live state is already one place. Keep the default market below the safety ceiling,
// with room for eight equally active players to fill it.
export function tradeLimits(policy: WorldBehaviorPolicy) {
  return {
    open: policy.trading?.maxOpenOffers ?? 1024,
    player: policy.trading?.maxPlayerOffers ?? 128,
    durationMs: String(
      policy.trading?.offerDurationMs ?? policy.environment?.dayLengthMs ?? OFFER_STANDS_MS,
    ),
  };
}
const stateSchema = z
  .array(
    z.union([
      actorOffers[0].extend({ deadline }),
      actorOffers[1].extend({ deadline }),
      visitorOffers[0].extend({ deadline }),
      visitorOffers[1].extend({ deadline }),
    ]),
  )
  .max(MAX_OPEN_TRADES)
  .refine((offers) =>
    offers.every((value, i) => i === 0 || offers[i - 1]!.tradeId < value.tradeId),
  );

export type TradingPolicy = z.infer<typeof policySchema>;
export type TradeSide = z.infer<typeof side>;
/** A side that is some of an amount. */
export type TradeAmount = z.infer<typeof amountSide>;
export const isTradeAmount = (value: TradeSide): value is TradeAmount => "kind" in value;
/**
 * A resident's offer as it is made: `actorId` gives `give` for `want` from `toActorId`, or from the
 * visitor `toPersonaId`, received into the store `receiveObjectId`, or by hand when it names none.
 */
export type ActorTradeOffer = z.infer<(typeof actorOffers)[number]>;
/**
 * A visitor's offer as it is made: `personaId` gives `give` for `want` from `toActorId` or
 * `toPersonaId`, received as a resident's is ([trades](../docs/trades.md#visitor-offers)).
 */
export type VisitorTradeOffer = z.infer<typeof visitorOffer>;
/**
 * An open offer, which stands until `deadline`; only a resident's has `actorId`, only a visitor's
 * `personaId`.
 */
export type TradeOffer = (ActorTradeOffer | VisitorTradeOffer) & { readonly deadline: SimTimeMs };
export const TRADE_PAYLOAD_SCHEMAS = Object.freeze({
  "trade.offer": z
    .union([
      actorOffers[0].extend({ schemaVersion: z.literal(1) }),
      actorOffers[1].extend({ schemaVersion: z.literal(1) }),
    ])
    .readonly(),
  "trade.accept": z
    .strictObject({
      schemaVersion: z.literal(1),
      tradeId: name,
      actorId: name,
      receiveObjectId: name.optional(),
    })
    .readonly(),
  "trade.decline": z
    .strictObject({ schemaVersion: z.literal(1), tradeId: name, actorId: name })
    .readonly(),
  "trade.withdraw": z
    .strictObject({ schemaVersion: z.literal(1), tradeId: name, actorId: name })
    .readonly(),
});
export type TradeOfferPayload = z.infer<(typeof TRADE_PAYLOAD_SCHEMAS)["trade.offer"]>;
export type TradeAcceptPayload = z.infer<(typeof TRADE_PAYLOAD_SCHEMAS)["trade.accept"]>;
export type TradeWithdrawPayload = z.infer<(typeof TRADE_PAYLOAD_SCHEMAS)["trade.withdraw"]>;
export type TradeDeclinePayload = z.infer<(typeof TRADE_PAYLOAD_SCHEMAS)["trade.decline"]>;
/** Whose offer an actor settled or declined: another actor's or a visitor's. */
type Offerer = Readonly<{ offererActorId: ObjectId }> | Readonly<{ offererPersonaId: string }>;
/**
 * What a settlement moves when a hand gives or takes, all in its own event: the amounts divided or
 * poured, then each thing that changed hands, and whose they are after it.
 */
export interface TradeMoves {
  readonly changes: readonly AmountChange[];
  readonly hands: readonly {
    readonly objectId: ObjectId;
    readonly to: Holder;
    readonly learn?: string;
  }[];
  readonly passes?: readonly OwnershipPass[];
}
// Decision: a trade has two sides, and each moves one thing or amount. What passes with a thing is
// bounded by what is in it (`applyTradeMoves`).
export const tradeMovesSchema = z.strictObject({
  changes: z
    .array(amountChangeSchema)
    .max(2)
    .refine((changes) =>
      changes.every(({ type }) => type === "amount.divided" || type === "resource.transferred"),
    ),
  hands: z
    .array(
      z.strictObject({ objectId: name, to: holderSchema, learn: z.string().min(1).optional() }),
    )
    .max(2),
  passes: z.array(z.custom<OwnershipPass>(isOwnershipPass)).min(1).optional(),
});
/** Why an offer ended unanswered: its time was up, or a side could no longer be delivered. */
export type TradeLapseReason = "time" | "goods";
export interface TradeLapsedPayload {
  readonly tradeId: string;
  readonly reason: TradeLapseReason;
  /** Who made the offer and whom it was made to, who are both told. */
  readonly from: Holder;
  readonly to: Holder;
  readonly give: TradeSide;
  readonly want: TradeSide;
}
export type TradeEventData =
  | Readonly<{ type: "trade.offered"; payload: ActorTradeOffer & { durationMs: string } }>
  | Readonly<{
      type: "trade.settled";
      /**
       * `actorId` accepted the offer of `offererActorId`, or of the visitor `offererPersonaId`;
       * `moves` is all that moved. A journal from before trades settled as one event has none, for
       * two transfers precede it there.
       */
      payload: Readonly<{
        tradeId: string;
        actorId: ObjectId;
        receiveObjectId?: string | undefined;
        moves?: TradeMoves;
      }> &
        Offerer;
    }>
  | Readonly<{ type: "trade.lapsed"; payload: TradeLapsedPayload }>
  | Readonly<{
      type: "trade.withdrawn";
      payload: Readonly<{ tradeId: string; actorId: ObjectId }>;
    }>
  | Readonly<{
      type: "trade.declined";
      /** `actorId` turned down the offer made to it; nothing moves. */
      payload: Readonly<{ tradeId: string; actorId: ObjectId }> & Offerer;
    }>;

function validate(schema: z.ZodType, value: unknown, path: string): void {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    refuse(
      parsed.error.issues.map(
        (issue) =>
          new EnvironmentValidationError(
            [path, ...issue.path.map(String)].join("."),
            "invalid trading",
          ),
      ),
    );
  }
}
export function validateTradingPolicy(value: unknown): asserts value is TradingPolicy {
  validate(policySchema, value, "policy.trading");
}
export function validateTradeState(value: unknown): asserts value is readonly TradeOffer[] {
  validate(stateSchema, value, "state.trades");
}
/** Genesis: no open offers. */
export function initialTrades(): readonly TradeOffer[] {
  return [];
}
/** The first path where `state.trades` disagrees with `policy.trading`, else undefined. */
export function tradeDisagreement(
  policy: WorldBehaviorPolicy,
  state: WorldState,
): string | undefined {
  if (policy.trading === undefined) return state.trades === undefined ? undefined : "state.trades";
  if (state.trades === undefined || !stateSchema.safeParse(state.trades).success)
    return "state.trades";
  const limits = tradeLimits(policy);
  if (state.trades.length > limits.open) return "state.trades";
  const players = new Map<string, number>();
  for (const offer of state.trades) {
    if (!("personaId" in offer)) continue;
    const count = (players.get(offer.personaId) ?? 0) + 1;
    if (count > limits.player) return "state.trades";
    players.set(offer.personaId, count);
  }
  return undefined;
}
/** `state.trades` with `added`, made at `at`, in id order; the caller has checked its id is new. */
export function withTrade(
  trades: readonly TradeOffer[],
  added: ActorTradeOffer | VisitorTradeOffer,
  at: SimTimeMs,
  durationMs: string,
): readonly TradeOffer[] {
  return [...trades, { ...added, deadline: (at + BigInt(durationMs)) as SimTimeMs }].sort(
    (left, right) => (left.tradeId === right.tradeId ? 0 : left.tradeId < right.tradeId ? -1 : 1),
  );
}

/** True for a visitor's offer. */
export function isVisitorTradeOffer<Offer extends ActorTradeOffer | VisitorTradeOffer>(
  offer: Offer,
): offer is Offer & VisitorTradeOffer {
  return "personaId" in offer;
}
/** Who made an offer, and whom it is made to. */
export function tradeParties(offer: ActorTradeOffer | VisitorTradeOffer): {
  readonly from: Holder;
  readonly to: Holder;
} {
  const actor = (objectId: string) =>
    ({ kind: "character", objectId: objectId as ObjectId }) as const;
  const persona = (personaId: string) =>
    ({ kind: "persona", personaId: personaId as WorldPersonaId }) as const;
  return {
    from: isVisitorTradeOffer(offer) ? persona(offer.personaId) : actor(offer.actorId),
    to: "toPersonaId" in offer ? persona(offer.toPersonaId) : actor(offer.toActorId),
  };
}
/**
 * The store that whoever made an offer takes `want` into; undefined when they take it by hand. A
 * visitor takes any whole thing or declared kind by hand, whatever an older offer of theirs names.
 */
export function offererStore(offer: ActorTradeOffer | VisitorTradeOffer): string | undefined {
  const { want, receiveObjectId } = offer;
  if (!isTradeAmount(want)) return undefined;
  return isVisitorTradeOffer(offer) && !isBuiltInKind(want.kind) ? undefined : receiveObjectId;
}
/** Whether handing `side` over moves its thing itself, with all in it: it is that thing, or all of it by hand. */
export function goesWhole(state: WorldState, side: TradeSide, into: string | undefined): boolean {
  if (!isTradeAmount(side)) return true;
  const held = findEntity(state.entities, side.objectId)?.resource?.quantity;
  return into === undefined && held === side.quantity;
}
/** What `side` hands over into `into`, or by hand: its thing, and all in it when that goes whole. */
export function handedOver(
  state: WorldState,
  side: TradeSide,
  into: string | undefined,
): readonly string[] {
  return goesWhole(state, side, into) ? withInside(state, side.objectId) : [side.objectId];
}
/** The state once all that a settlement moves has moved, at its own time and revision. */
export function applyTradeMoves(state: WorldState, moves: TradeMoves): WorldState {
  if (!tradeMovesSchema.safeParse(moves).success)
    throw new EnvironmentValidationError("event.moves", "invalid trade settlement");
  const changed = moves.changes.reduce<WorldState>(changeAmounts, state);
  const { passes = [] } = moves;
  const along = new Set(moves.hands.flatMap(({ objectId }) => withInside(changed, objectId)));
  if (
    passes.some(
      ({ objectId, owner, from, by }) =>
        !along.has(objectId) &&
        !(
          by === "trade" &&
          from === null &&
          owner?.kind === "persona" &&
          moves.changes.some(
            (change) =>
              change.type === "resource.transferred" && change.payload.toObjectId === objectId,
          ) &&
          sameOwner(findEntity(changed.entities, objectId)?.heldBy ?? null, owner)
        ),
    ) ||
    new Set(passes.map(({ objectId }) => objectId)).size < passes.length
  )
    throw new EnvironmentValidationError("event.moves.passes", "only what is handed over passes");
  const passed = passes.reduce(applyOwnershipPass, changed);
  const entities = moves.hands.reduce((things, { objectId, to }) => {
    const thing = findEntity(things, objectId);
    if (thing === undefined)
      throw new EnvironmentValidationError("event.moves.hands", "no such thing");
    return withEntities(
      things,
      withInside({ entities: things }, objectId).map((id) => {
        const part = findEntity(things, id)!;
        const root = id === objectId;
        const { containerId, ...free } = part.containment ?? {};
        const carriage = carriedFrom(
          part,
          root || to.kind === "persona" ? to : undefined,
          containerId,
        );
        return [
          part.objectId,
          {
            ...part,
            carriage,
            ...(root && { heldBy: to }),
            ...(root && part.containment && { containment: free as typeof part.containment }),
          },
        ] as const;
      }),
    );
  }, passed.entities);
  // Whoever hands a garment over no longer wears it.
  const handed = new Set<string>(moves.hands.map(({ objectId }) => objectId));
  const visitors = passed.visitors?.map((body) => {
    let next = body;
    if (body.needs?.worn.some((id) => handed.has(id)))
      next = {
        ...body,
        needs: { ...body.needs, worn: body.needs.worn.filter((id) => !handed.has(id)) },
      };
    for (const { objectId, to, learn } of moves.hands) {
      if (
        learn &&
        to.kind === "persona" &&
        body.personaId === to.personaId &&
        visitorKey(body) === learn &&
        !next.discoveries.includes(objectId)
      )
        next = { ...next, discoveries: [...next.discoveries, objectId] };
    }
    return next;
  });
  return { ...passed, entities, ...(visitors && { visitors }) };
}
/** A visitor's decided trade action ([trades](../docs/trades.md#visitor-offers)); no fact names an actor's command. */
export type VisitorTradeFact =
  | Readonly<{
      action: "trade-offer";
      personaId: string;
      offer: VisitorTradeOffer;
      durationMs: string;
    }>
  | Readonly<{
      action: "trade-accept";
      personaId: string;
      tradeId: string;
      receiveObjectId?: string | undefined;
      /** As in `trade.settled`. */
      moves?: TradeMoves;
    }>
  | Readonly<{ action: "trade-decline" | "trade-withdraw"; personaId: string; tradeId: string }>;
const factSchema = z.union([
  z.strictObject({
    action: z.literal("trade-offer"),
    personaId: name,
    offer: visitorOffer,
    durationMs: z.string().regex(/^[1-9]\d{0,15}$/u),
  }),
  z.strictObject({
    action: z.literal("trade-accept"),
    personaId: name,
    tradeId: name,
    receiveObjectId: name.optional(),
    moves: tradeMovesSchema.optional(),
  }),
  z.strictObject({
    action: z.enum(["trade-decline", "trade-withdraw"]),
    personaId: name,
    tradeId: name,
  }),
]);
/** A recorded visitor trade fact, or undefined when `value` is not one. */
export function parseVisitorTradeFact(value: unknown): VisitorTradeFact | undefined {
  const parsed = factSchema.safeParse(value);
  return parsed.success ? (parsed.data as VisitorTradeFact) : undefined;
}

/**
 * A visitor's goods of `kind`: the can (water) or basket (food) of the open plot `personaId` holds,
 * while it is in place (`openPlotHolderInPlace`); else undefined.
 */
export function visitorTradeHolder(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  personaId: string,
  kind: string,
): Readonly<{ plot: PlotDeclaration; objectId: string; spaceId: string }> | undefined {
  const plotId = state.plots?.find((entry) => entry.holderPersonaId === personaId)?.plotId;
  const plot = policy.plots?.entries.find((entry) => entry.id === plotId);
  if (!isBuiltInKind(kind)) return undefined;
  const key = kind === "water" ? "waterObjectId" : "foodObjectId";
  if (plot === undefined || !openPlotHolderInPlace(state, plot, key)) return undefined;
  const spaceId = findEntity(state.entities, plot.plantId)!.spaceId;
  return { plot, objectId: plot[key]!, spaceId };
}
