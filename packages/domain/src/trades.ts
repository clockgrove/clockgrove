// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import { z } from "zod";
import { isBuiltInKind } from "./amounts.js";
import {
  materialQuantitySchema,
  RESOURCE_KINDS,
  resourceKindSchema,
} from "./components/catalog/index.js";
import { findEntity } from "./entity-list.js";
import { EnvironmentValidationError } from "./environment/environment.js";
import { openPlotHolderInPlace, type PlotDeclaration } from "./plots.js";
import type { WorldBehaviorPolicy, WorldState } from "./world.js";

/** At most this many open offers in a world; a further `trade.offer` is refused. */
export const MAX_OPEN_TRADES = 64;
/**
 * At most this many of the open offers are one visitor's, so no visitor fills a world's offers.
 * Decision: an eighth of `MAX_OPEN_TRADES`, room for an offer to each of a few neighbours and growers.
 */
export const MAX_VISITOR_OFFERS = 8;
const name = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const side = z.strictObject({
  objectId: name,
  kind: resourceKindSchema,
  quantity: materialQuantitySchema.refine((value) => value > 0),
});
const offer = z.strictObject({
  tradeId: name,
  actorId: name,
  give: side,
  receiveObjectId: name,
  toActorId: name,
  want: side,
});
const plotSide = side.extend({ kind: z.enum(RESOURCE_KINDS) });
/** A grower's offer to a visitor, whose goods are its plot's can and basket: food and water alone. */
const offerToVisitor = z.strictObject({
  tradeId: name,
  actorId: name,
  give: plotSide,
  receiveObjectId: name,
  toPersonaId: name,
  want: plotSide,
});
const visitorFields = {
  tradeId: name,
  personaId: name,
  give: side,
  receiveObjectId: name,
  want: side,
};
/** A visitor's offer, to a grower (`toActorId`) or to another visitor (`toPersonaId`). */
const visitorOffer = z.union([
  z.strictObject({ ...visitorFields, toActorId: name }),
  z.strictObject({ ...visitorFields, toPersonaId: name }),
]);
const policySchema = z.strictObject({ schemaVersion: z.literal(1) });
const stateSchema = z
  .array(z.union([offer, offerToVisitor, visitorOffer]))
  .max(MAX_OPEN_TRADES)
  .refine((offers) =>
    offers.every((value, i) => i === 0 || offers[i - 1]!.tradeId < value.tradeId),
  );

export type TradingPolicy = z.infer<typeof policySchema>;
export type TradeSide = z.infer<typeof side>;
/**
 * A grower's offer: `actorId` gives `give` for `want` from `toActorId`, or from the visitor
 * `toPersonaId`, received into `receiveObjectId`.
 */
export type ActorTradeOffer = z.infer<typeof offer> | z.infer<typeof offerToVisitor>;
/**
 * A visitor's offer: `personaId` gives `give` from its plot's goods for `want` from `toActorId` or
 * `toPersonaId`, received into `receiveObjectId` ([trades](../docs/trades.md#visitor-offers)).
 */
export type VisitorTradeOffer = z.infer<typeof visitorOffer>;
/** An open offer; only a grower's has `actorId`, only a visitor's `personaId`. */
export type TradeOffer = ActorTradeOffer | VisitorTradeOffer;
export const TRADE_PAYLOAD_SCHEMAS = Object.freeze({
  "trade.offer": z
    .union([
      offer.extend({ schemaVersion: z.literal(1) }),
      offerToVisitor.extend({ schemaVersion: z.literal(1) }),
    ])
    .readonly(),
  "trade.accept": z
    .strictObject({
      schemaVersion: z.literal(1),
      tradeId: name,
      actorId: name,
      receiveObjectId: name,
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
export type TradeEventData =
  | Readonly<{ type: "trade.offered"; payload: ActorTradeOffer }>
  | Readonly<{
      type: "trade.settled";
      /**
       * `actorId` accepted the offer of `offererActorId`, or of the visitor `offererPersonaId`;
       * two transfers precede this event.
       */
      payload:
        | Readonly<{
            tradeId: string;
            actorId: ObjectId;
            offererActorId: ObjectId;
            receiveObjectId: ObjectId;
          }>
        | Readonly<{
            tradeId: string;
            actorId: ObjectId;
            offererPersonaId: string;
            receiveObjectId: ObjectId;
          }>;
    }>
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
    const at = parsed.error.issues[0]?.path.map(String).join(".");
    throw new EnvironmentValidationError(at ? `${path}.${at}` : path, "invalid trading");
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
  return undefined;
}
/** `state.trades` with `added` in id order; the caller has checked its id is new. */
export function withTrade(trades: readonly TradeOffer[], added: TradeOffer): readonly TradeOffer[] {
  return [...trades, added].sort((left, right) =>
    left.tradeId === right.tradeId ? 0 : left.tradeId < right.tradeId ? -1 : 1,
  );
}

/** True for a visitor's offer. */
export function isVisitorTradeOffer(offer: TradeOffer): offer is VisitorTradeOffer {
  return "personaId" in offer;
}
/** A visitor's decided trade action ([trades](../docs/trades.md#visitor-offers)); no fact names an actor's command. */
export type VisitorTradeFact =
  | Readonly<{ action: "trade-offer"; personaId: string; offer: VisitorTradeOffer }>
  | Readonly<{
      action: "trade-accept";
      personaId: string;
      tradeId: string;
      receiveObjectId: string;
    }>
  | Readonly<{ action: "trade-decline" | "trade-withdraw"; personaId: string; tradeId: string }>;
const factSchema = z.union([
  z.strictObject({ action: z.literal("trade-offer"), personaId: name, offer: visitorOffer }),
  z.strictObject({
    action: z.literal("trade-accept"),
    personaId: name,
    tradeId: name,
    receiveObjectId: name,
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
