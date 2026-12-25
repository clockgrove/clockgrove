import { isVisitorTradeOffer, parseVisitorTradeFact, visitorTradeHolder } from "@clockgrove/domain";
import {
  applyVisitorTradeFact,
  decideVisitorTrade,
  resolveVisitorParty,
  type VisitorTradeAction,
} from "@clockgrove/kernel";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { offer } from "../offers.js";
import { decodeAction, holdsOnly, joined } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    trades: { readonly commons: VisitorTradeAction };
  }
}

const TRADE_KINDS: readonly unknown[] = ["food", "water"];
const TRADE_ACTION_FIELDS: Readonly<Record<VisitorTradeAction["kind"], readonly string[]>> = {
  "trade-offer": ["to", "give", "giveQuantity", "want", "wantQuantity"],
  "trade-accept": ["tradeId"],
  "trade-decline": ["tradeId"],
  "trade-withdraw": ["tradeId"],
};

/** Trade actions share `visitor.commons` too; their kinds start `trade-`. */
export function isVisitorTradeAction(action: {
  readonly kind: string;
}): action is VisitorTradeAction {
  return Object.hasOwn(TRADE_ACTION_FIELDS, action.kind);
}

function tradeField(field: string, value: unknown): boolean {
  if (field.endsWith("Quantity")) return Number.isSafeInteger(value);
  if (field === "give" || field === "want") return TRADE_KINDS.includes(value);
  return typeof value === "string";
}

export const tradesFamily: VisitorFamily<"trades"> = {
  id: "trades",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  decode({ payload }) {
    if (!holdsOnly(payload, "action")) return undefined;
    const commons = decodeAction<VisitorTradeAction>(
      TRADE_ACTION_FIELDS,
      payload.action,
      tradeField,
    );
    return commons && joined({ commons });
  },
  offers({ act, behavior, state, things, people, personaId }) {
    if (!behavior.trading || !state.trades) return [];
    const names = new Map([...things, ...people].map(({ id, name }) => [id, name]));
    const open = (action: VisitorTradeAction, says: string) =>
      decideVisitorTrade(behavior, state, act, action).ok
        ? [offer(action, says, VISITOR_COMMONS, { action })]
        : [];
    const held = (kind: "food" | "water") => {
      const holder = visitorTradeHolder(behavior, state, personaId, kind);
      return state.entities.find(({ objectId }) => objectId === holder?.objectId)?.resource
        ?.quantity;
    };
    const partners = [
      ...things.filter(({ id, objectId, entity }) => entity.needs && id === String(objectId)),
      ...people,
    ];
    return [
      ...partners.flatMap(({ id, name }) =>
        (["food", "water"] as const).flatMap((give) => {
          const want = give === "food" ? "water" : "food";
          const some = { kind: "trade-offer", to: id, give, want } as const;
          const one = { ...some, giveQuantity: 1, wantQuantity: 1 };
          // Who may trade with whom does not turn on the amounts, except what one has to give.
          if (!decideVisitorTrade(behavior, state, act, one).ok) return [];
          return [
            offer(
              some,
              `offer ${name} some of your ${give} for some ${want}`,
              VISITOR_COMMONS,
              { action: some },
              {
                giveQuantity: {
                  kind: "amount",
                  says: `how much ${give} they offer to give`,
                  most: held(give) ?? 1,
                },
                // What is asked for is bounded by no rule but being a whole number.
                wantQuantity: {
                  kind: "amount",
                  says: `how much ${want} they ask for`,
                  most: Number.MAX_SAFE_INTEGER,
                },
              },
            ),
          ];
        }),
      ),
      ...state.trades.flatMap((trade) => {
        if (!isVisitorTradeOffer(trade)) return [];
        const { tradeId, give, want } = trade;
        const goods = `${give.quantity} ${give.kind} for ${want.quantity} ${want.kind}`;
        if (trade.personaId === personaId)
          return open({ kind: "trade-withdraw", tradeId }, `withdraw your offer of ${goods}`);
        const from = names.get(trade.personaId) ?? "another visitor";
        return [
          ...open({ kind: "trade-accept", tradeId }, `accept the offer of ${goods} from ${from}`),
          ...open({ kind: "trade-decline", tradeId }, `decline the offer of ${goods} from ${from}`),
        ];
      }),
    ];
  },
  // Trade actions need no commons policy or role: any joined visitor may trade a plot's goods.
  run: (act, { commons }) =>
    recordFact(
      act,
      decideVisitorTrade(
        act.behavior.policy,
        act.state,
        {
          personaId: act.personaId,
          spaceId: act.spaceId,
          partyOf: (operand) => resolveVisitorParty(act.policy, act.current, act, operand),
        },
        commons,
      ),
    ),
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseVisitorTradeFact, applyVisitorTradeFact),
  },
};
