import { parseVisitorTradeFact } from "@clockgrove/domain";
import {
  applyVisitorTradeFact,
  decideVisitorTrade,
  type VisitorTradeAction,
} from "@clockgrove/kernel";
import { VISITOR_COMMONS } from "../events.js";
import { recordAmounts, recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { handsMap } from "../mobility.js";
import { decodeAction, holdsOnly, joined } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    trades: { readonly commons: VisitorTradeAction };
  }
}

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
  // Trade actions need no commons policy or role: any joined visitor may trade a plot's goods.
  run(act, { commons }) {
    const { personaId, spaceId, current, state } = act;
    const visitor = {
      personaId,
      spaceId,
      current,
      policy: handsMap(act.installed, act.policy),
      roles: act.request.authorityDecision.inputs.roles,
    };
    const decision = decideVisitorTrade(act.behavior.policy, state, visitor, commons);
    return decision.ok && "hands" in decision
      ? recordAmounts(act, decision)
      : recordFact(act, decision);
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseVisitorTradeFact, applyVisitorTradeFact),
  },
};
