import type { ObjectId } from "@clockgrove/contracts";
import { z } from "zod";
import { materialQuantitySchema } from "./components/catalog/index.js";
import { EnvironmentValidationError } from "./environment/environment.js";
import type { WorldBehaviorPolicy, WorldState } from "./world.js";

/** At most this many open offers in a world; a further `trade.offer` is refused. */
export const MAX_OPEN_TRADES = 64;
const name = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const side = z.strictObject({
  objectId: name,
  kind: z.enum(["food", "water"]),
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
const policySchema = z.strictObject({ schemaVersion: z.literal(1) });
const stateSchema = z
  .array(offer)
  .max(MAX_OPEN_TRADES)
  .refine((offers) =>
    offers.every((value, i) => i === 0 || offers[i - 1]!.tradeId < value.tradeId),
  );

export type TradingPolicy = z.infer<typeof policySchema>;
export type TradeSide = z.infer<typeof side>;
/** An open offer: `actorId` gives `give` for `want` from `toActorId`, received into `receiveObjectId`. */
export type TradeOffer = z.infer<typeof offer>;
export const TRADE_PAYLOAD_SCHEMAS = Object.freeze({
  "trade.offer": offer.extend({ schemaVersion: z.literal(1) }).readonly(),
  "trade.accept": z
    .strictObject({
      schemaVersion: z.literal(1),
      tradeId: name,
      actorId: name,
      receiveObjectId: name,
    })
    .readonly(),
  "trade.withdraw": z
    .strictObject({ schemaVersion: z.literal(1), tradeId: name, actorId: name })
    .readonly(),
});
export type TradeOfferPayload = z.infer<(typeof TRADE_PAYLOAD_SCHEMAS)["trade.offer"]>;
export type TradeAcceptPayload = z.infer<(typeof TRADE_PAYLOAD_SCHEMAS)["trade.accept"]>;
export type TradeWithdrawPayload = z.infer<(typeof TRADE_PAYLOAD_SCHEMAS)["trade.withdraw"]>;
export type TradeEventData =
  | Readonly<{ type: "trade.offered"; payload: TradeOffer }>
  | Readonly<{
      type: "trade.settled";
      /** `actorId` accepted the offer of `offererActorId`; two transfers precede this event. */
      payload: Readonly<{
        tradeId: string;
        actorId: ObjectId;
        offererActorId: ObjectId;
        receiveObjectId: ObjectId;
      }>;
    }>
  | Readonly<{
      type: "trade.withdrawn";
      payload: Readonly<{ tradeId: string; actorId: ObjectId }>;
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
