import type { ObjectId } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { declare } from "../events/declaration.js";
import { sameHolder } from "../people.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { listPart, requireEntity, validateOwnedPart } from "../state-checks.js";
import {
  applyTradeMoves,
  MAX_OPEN_TRADES,
  type TradeEventData,
  type TradeOffer,
  type TradingPolicy,
  tradeParties,
  validateTradeState,
  validateTradingPolicy,
  withTrade,
} from "../trades.js";

declare module "../section.js" {
  interface WorldSections {
    trades: {
      policy: "trading";
      state: "trades";
      command: "trades";
      events: TradeEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** Optional actor-to-actor trades ([trades](../../docs/trades.md)). */
    readonly trading?: TradingPolicy;
  }
  interface WorldState {
    /** Open trade offers in id order; present exactly when the policy declares `trading`. */
    readonly trades?: readonly TradeOffer[];
  }
}

const reduce: SectionReducer<"trades"> = (state, event, advanced) => {
  switch (event.type) {
    case "trade.offered": {
      const { durationMs, ...payload } = event.payload;
      requireEntity(state, payload.actorId as ObjectId);
      if ("toActorId" in payload) requireEntity(state, payload.toActorId as ObjectId);
      if (
        state.trades === undefined ||
        state.trades.some((entry) => entry.tradeId === payload.tradeId) ||
        ("toActorId" in payload && payload.actorId === payload.toActorId) ||
        event.attribution.effectiveActorId !== payload.actorId
      )
        throw new DomainValidationError("event.tradeId", "invalid trade offer");
      const trades = withTrade(state.trades, payload, event.simulationTime, durationMs);
      validateTradeState(trades);
      return { ...advanced, trades };
    }
    case "trade.settled":
    case "trade.declined":
    case "trade.withdrawn": {
      const payload = event.payload;
      const open = state.trades?.find((entry) => entry.tradeId === payload.tradeId);
      const settled = event.type === "trade.withdrawn" ? undefined : event.payload;
      const party =
        settled === undefined
          ? open !== undefined && "actorId" in open && open.actorId === payload.actorId
          : open !== undefined &&
            "toActorId" in open &&
            open.toActorId === payload.actorId &&
            ("offererActorId" in settled
              ? "actorId" in open && open.actorId === settled.offererActorId
              : "personaId" in open && open.personaId === settled.offererPersonaId);
      if (open === undefined || !party || event.attribution.effectiveActorId !== payload.actorId)
        throw new DomainValidationError("event.tradeId", "invalid trade settlement");
      const moves = event.type === "trade.settled" ? event.payload.moves : undefined;
      return {
        ...(moves === undefined ? advanced : applyTradeMoves(advanced, moves)),
        trades: state.trades!.filter((entry) => entry !== open),
      };
    }
    case "trade.lapsed": {
      const { tradeId, from, to } = event.payload;
      const open = state.trades?.find((entry) => entry.tradeId === tradeId);
      const parties = open && tradeParties(open);
      if (!parties || !sameHolder(parties.from, from) || !sameHolder(parties.to, to))
        throw new DomainValidationError("event.tradeId", "no such open offer");
      return { ...advanced, trades: state.trades!.filter((entry) => entry !== open) };
    }
  }
};

export const tradesSection: WorldSection<"trades"> = {
  id: "trades",
  policy: {
    trading: {
      order: 120,
      check: (policy) => validateTradingPolicy(policy.trading),
      decode: (value) => value as TradingPolicy,
    },
  },
  state: {
    trades: {
      order: 80,
      check: (state) => validateOwnedPart(state.trades, validateTradeState),
      change: listPart("trades", validateTradeState, (r: TradeOffer) => r.tradeId, MAX_OPEN_TRADES),
      decode: (value) => value as readonly TradeOffer[],
    },
  },
  events: {
    "trade.declined": declare(1, ["payload", "actorId"], ["payload", "offererActorId"], null),
    "trade.lapsed": declare(1, null, null, null),
    "trade.offered": declare(1, ["payload", "actorId"], ["payload", "toActorId"], null),
    "trade.settled": {
      ...declare(1, ["payload", "actorId"], ["payload", "offererActorId"], null),
      feed: "resource",
    },
    "trade.withdrawn": declare(1, ["payload", "actorId"], null, null),
  },
  reduce,
};
