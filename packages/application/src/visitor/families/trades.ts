import {
  amountKind,
  isBuiltInKind,
  isVisitorTradeOffer,
  parseVisitorTradeFact,
  visitorTradeHolder,
} from "@clockgrove/domain";
import {
  applyVisitorTradeFact,
  decideVisitorTrade,
  heldAmounts,
  resolveVisitorParty,
  type VisitorTradeAction,
  visitorGoods,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../act.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordAmounts, recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { handsMap } from "../mobility.js";
import { offer } from "../offers.js";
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

/**
 * Judges a trade by the plot, hands and roles of the visitor whose act it is, naming a grower by the
 * handle they know it by.
 */
function decideTrade(act: VisitorAct, action: VisitorTradeAction) {
  const { personaId, spaceId, current, state } = act;
  const visitor = {
    personaId,
    spaceId,
    current,
    policy: handsMap(act.installed),
    roles: act.request.authorityDecision.inputs.roles,
    partyOf: (operand: string) => resolveVisitorParty(act.policy, current, act, operand),
  };
  return decideVisitorTrade(act.behavior.policy, state, visitor, action);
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
    const names = new Map([
      ...things.map(({ objectId, name }) => [String(objectId), name] as const),
      ...people.map(({ id, name }) => [id, name] as const),
    ]);
    const open = (action: VisitorTradeAction, says: string) =>
      decideTrade(act, action).ok ? [offer(action, says, VISITOR_COMMONS, { action })] : [];
    const declared = (kind: string | undefined) => amountKind(behavior, kind);
    const unitsOf = (kind: string, count = 2) => {
      const unit = declared(kind);
      return unit ? (count === 1 ? unit.one : unit.many) : kind;
    };
    /** A plot's food and water, and each declared kind in someone's hands. */
    const goodsOf = (who: string) => [
      ...new Set([
        "food",
        "water",
        ...heldAmounts(act.current, who).flatMap(({ resource }) =>
          declared(resource!.kind) ? [resource!.kind] : [],
        ),
      ]),
    ];
    const held = (kind: string) => {
      if (declared(kind)) return heldAmounts(act.current, personaId, kind)[0]?.resource?.quantity;
      const holder = visitorTradeHolder(behavior, state, personaId, kind);
      return state.entities.find(({ objectId }) => objectId === holder?.objectId)?.resource
        ?.quantity;
    };
    const partners = [...things.filter(({ entity }) => entity.needs), ...people];
    return [
      ...partners.flatMap(({ id, name }) =>
        goodsOf(personaId).flatMap((give) => {
          const most = held(give) ?? 1;
          // What cannot be split is offered all together, so its quantity is not theirs to say.
          const whole = declared(give)?.splits === false;
          return goodsOf(id)
            .filter((want) => want !== give)
            .flatMap((want) => {
              const some = {
                kind: "trade-offer",
                to: id,
                give,
                want,
                ...(whole && { giveQuantity: most }),
              } as const;
              // Who may trade with whom does not turn on the amounts, except what one has to give.
              if (!decideTrade(act, { giveQuantity: 1, ...some, wantQuantity: 1 }).ok) return [];
              return [
                offer(
                  some,
                  `offer ${name} ${whole ? "all" : "some"} of your ${unitsOf(give)} for some ${unitsOf(want)}`,
                  VISITOR_COMMONS,
                  { action: some },
                  {
                    ...(!whole && {
                      giveQuantity: {
                        kind: "amount",
                        says: `how much ${unitsOf(give)} they offer to give`,
                        most,
                      },
                    }),
                    // What is asked for is bounded by no rule but being a whole number.
                    wantQuantity: {
                      kind: "amount",
                      says: `how much ${unitsOf(want)} they ask for`,
                      most: Number.MAX_SAFE_INTEGER,
                    },
                  },
                ),
              ];
            });
        }),
      ),
      ...state.trades.flatMap((trade) => {
        const { tradeId, give, want } = trade;
        const goods = [give, want]
          .map(({ kind, quantity }) => `${quantity} ${unitsOf(kind, quantity)}`)
          .join(" for ");
        const byVisitor = isVisitorTradeOffer(trade);
        if (byVisitor && trade.personaId === personaId)
          return open({ kind: "trade-withdraw", tradeId }, `withdraw your offer of ${goods}`);
        const from = byVisitor
          ? (names.get(trade.personaId) ?? "another visitor")
          : (names.get(trade.actorId) ?? "a grower");
        return [
          ...open({ kind: "trade-accept", tradeId }, `accept the offer of ${goods} from ${from}`),
          ...open({ kind: "trade-decline", tradeId }, `decline the offer of ${goods} from ${from}`),
        ];
      }),
    ];
  },
  reads({ payload }, { behavior, world, personaId }) {
    const action = payload.action as VisitorTradeAction;
    const open =
      action.kind === "trade-accept"
        ? world.trades?.find(({ tradeId }) => tradeId === action.tradeId)
        : undefined;
    // Goods from someone's hands may be divided, which makes a thing: the world's things are counted.
    if (open && !(isBuiltInKind(open.give.kind) && isBuiltInKind(open.want.kind))) return undefined;
    return visitorGoods(behavior, world, personaId, action);
  },
  // Trade actions need no commons policy or role: any joined visitor may trade a plot's goods.
  run(act, { commons }) {
    const decision = decideTrade(act, commons);
    return decision.ok && "hands" in decision
      ? recordAmounts(act, decision)
      : recordFact(act, decision);
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseVisitorTradeFact, applyVisitorTradeFact),
  },
};
