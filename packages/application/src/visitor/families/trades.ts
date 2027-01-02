import {
  amountKind,
  heldForSomeone,
  isBuiltInKind,
  isTradeAmount,
  isVisitorTradeOffer,
  parseVisitorTradeFact,
  type TradeSide,
  visitorKey,
  visitorTradeHolder,
} from "@clockgrove/domain";
import {
  applyVisitorTradeFact,
  countedHandle,
  decideVisitorTrade,
  heldAmounts,
  resolveVisitorParty,
  resolveVisitorSource,
  usableResource,
  type VisitorTradeAction,
  visitorGoods,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../act.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { tradeResult } from "../goods-results.js";
import { keptDenial } from "../holding-for.js";
import { handsMap } from "../mobility.js";
import { carriedFinds, offer, offersFrom } from "../offers.js";
import { decodeAction, holdsOnly, isRecord, joined } from "../reading.js";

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
 * Judges a trade by the plot, hands and roles of the visitor whose act it is, naming a grower or a
 * thing by the handle they know it by.
 */
function decideTrade(act: VisitorAct, action: VisitorTradeAction, exposed = carriedFinds(act)) {
  const { personaId, spaceId, current, state } = act;
  const visitor = {
    visitorKey: visitorKey(act),
    personaId,
    spaceId,
    policy: handsMap(act.installed),
    roles: act.request.authorityDecision.inputs.roles,
    partyOf: (operand: string) => resolveVisitorParty(act.policy, current, act, operand),
    thingOf: (operand: string) =>
      resolveVisitorSource(act.policy, current, act, operand) ??
      [...exposed.values()].find((view) => view.id === operand)?.item.id,
  };
  const decision = decideVisitorTrade(act.behavior.policy, state, visitor, action);
  if (!decision.ok) return decision;
  const { fact } = decision;
  const trade =
    fact.action === "trade-offer"
      ? fact.offer
      : fact.action === "trade-accept"
        ? state.trades?.find((t) => t.tradeId === fact.tradeId)
        : undefined;
  return trade &&
    (heldForSomeone(state, trade.give.objectId) || heldForSomeone(state, trade.want.objectId))
    ? keptDenial
    : decision;
}

export const tradesFamily: VisitorFamily<"trades"> = {
  id: "trades",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  decode({ payload }) {
    if (!holdsOnly(payload, "action") || !isRecord(payload.action)) return undefined;
    const { action } = payload;
    // A side with no quantity is a whole thing.
    const offered = TRADE_ACTION_FIELDS["trade-offer"].filter(
      (field) => !field.endsWith("Quantity") || Object.hasOwn(action, field),
    );
    const fields = { ...TRADE_ACTION_FIELDS, "trade-offer": offered };
    const commons = decodeAction<VisitorTradeAction>(fields, action, tradeField);
    return commons && joined({ commons });
  },
  offers: offersFrom(({ act, behavior, state, things, people, personaId }) => {
    if (!behavior.trading || !state.trades) return [];
    const exposed = carriedFinds(act);
    const names = new Map([
      ...[...exposed].map(([id, view]) => [id, view.name] as const),
      ...things.map(({ objectId, name }) => [String(objectId), name] as const),
      ...people.map(({ id, name }) => [id, name] as const),
    ]);
    const open = (action: VisitorTradeAction, says: string) =>
      decideTrade(act, action, exposed).ok
        ? [offer(action, says, VISITOR_COMMONS, { action })]
        : [];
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
        ...heldAmounts(act.current, who).flatMap((thing) => {
          const { kind } = usableResource(state, thing)!;
          return declared(kind) ? [kind] : [];
        }),
      ]),
    ];
    const map = handsMap(act.installed);
    const limit = (thing: ReturnType<typeof heldAmounts>[number]) =>
      countedHandle(map, state, act, thing) ? usableResource(state, thing)!.quantity : undefined;
    const held = (kind: string) => {
      const plot = visitorTradeHolder(behavior, state, personaId, kind);
      const store = plot && state.entities.find(({ objectId }) => objectId === plot.objectId);
      if (store) return { most: usableResource(state, store)?.quantity };
      const thing = heldAmounts(act.current, personaId, kind)[0];
      return { most: thing && limit(thing), quantity: usableResource(state, thing)?.quantity };
    };
    const given = (kind: string, most: number) =>
      ({
        kind: "amount",
        omitted: "ask",
        label: `units of ${unitsOf(kind)} to give`,
        singular: `unit of ${unitsOf(kind)} to give`,
        says: `how much ${unitsOf(kind)} they offer to give`,
        most,
      }) as const;
    // What is asked for is bounded by no rule but being a whole number.
    const asked = (kind: string) =>
      ({
        kind: "amount",
        omitted: "ask",
        label: `units of ${unitsOf(kind)} to receive`,
        singular: `unit of ${unitsOf(kind)} to receive`,
        says: `how much ${unitsOf(kind)} they ask for`,
        most: Number.MAX_SAFE_INTEGER,
      }) as const;
    const nameOf = (id: string) =>
      names.get(id) ?? things.find(({ objectId }) => objectId === id)?.name;
    /** Whole things in someone's hands that this visitor can name, beside the amounts they have. */
    const wholes = (who: string) =>
      act.current.possessions.flatMap(({ objectId, holder }) => {
        const name = nameOf(objectId);
        const theirs = (holder.kind === "persona" ? holder.personaId : holder.objectId) === who;
        const kind = usableResource(
          state,
          state.entities.find((entity) => entity.objectId === objectId),
        )?.kind;
        return theirs && name !== undefined && !declared(kind)
          ? [
              {
                objectId:
                  exposed.get(objectId)?.id ??
                  things.find((thing) => thing.objectId === objectId)?.id ??
                  objectId,
                name,
              },
            ]
          : [];
      });
    // Without being named, food or water comes from the plot, so what they carry of it is named.
    const carried = heldAmounts(act.current, personaId).flatMap((thing) => {
      const { objectId } = thing;
      const { kind } = usableResource(state, thing)!;
      const name = nameOf(objectId);
      return name !== undefined && visitorTradeHolder(behavior, state, personaId, kind)
        ? [{ objectId, name, kind, quantity: limit(thing) ?? Number.MAX_SAFE_INTEGER }]
        : [];
    });
    const partners = [...things.filter(({ entity }) => entity.actor), ...people];
    return [
      ...partners.flatMap(({ id, name }) =>
        goodsOf(personaId).flatMap((give) => {
          const { most, quantity } = held(give);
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
                ...(whole && most !== undefined && { giveQuantity: most }),
              } as const;
              // A whole bundle needs its quantity to settle, even when the public choice must omit it.
              const action =
                whole && quantity !== undefined ? { ...some, giveQuantity: quantity } : some;
              // Who may trade with whom does not turn on the amounts, except what one has to give.
              if (!decideTrade(act, { giveQuantity: 1, ...action, wantQuantity: 1 }).ok) return [];
              return [
                offer(
                  some,
                  `offer ${name} ${whole ? "all" : "some"} of your ${unitsOf(give)} for some ${unitsOf(want)}`,
                  VISITOR_COMMONS,
                  { action },
                  {
                    ...(!whole && {
                      giveQuantity: given(give, most ?? Number.MAX_SAFE_INTEGER),
                    }),
                    wantQuantity: asked(want),
                  },
                ),
              ];
            });
        }),
      ),
      // A thing of either's for a thing or an amount of the other's.
      ...partners.flatMap(({ id, name }) => {
        const [mine, theirs] = [wholes(personaId), wholes(id)];
        const says = (give: string, want: string) => `offer ${name} ${give} for ${want}`;
        const swaps = mine.flatMap((give) => [
          ...theirs.map((want) => ({
            some: {
              kind: "trade-offer",
              to: id,
              give: give.objectId,
              want: want.objectId,
            } as const,
            asks: {},
            says: says(give.name, want.name),
          })),
          ...goodsOf(id).map((want) => ({
            some: { kind: "trade-offer", to: id, give: give.objectId, want } as const,
            asks: { wantQuantity: asked(want) },
            says: says(give.name, `some ${unitsOf(want)}`),
          })),
        ]);
        const bought = theirs.flatMap((want) =>
          goodsOf(personaId).map((give) => ({
            some: { kind: "trade-offer", to: id, give, want: want.objectId } as const,
            asks: { giveQuantity: given(give, held(give).most ?? Number.MAX_SAFE_INTEGER) },
            says: says(`some of your ${unitsOf(give)}`, want.name),
          })),
        );
        const sources = carried.flatMap(({ objectId: give, name: from, kind, quantity }) => {
          const said = `some of the ${unitsOf(kind)} from ${from}`;
          const giveQuantity = given(kind, quantity);
          return [
            ...theirs.map((want) => ({
              some: { kind: "trade-offer", to: id, give, want: want.objectId } as const,
              asks: { giveQuantity },
              says: says(said, want.name),
            })),
            ...goodsOf(id)
              .filter((want) => want !== kind)
              .map((want) => ({
                some: { kind: "trade-offer", to: id, give, want } as const,
                asks: { giveQuantity, wantQuantity: asked(want) },
                says: says(said, `some ${unitsOf(want)}`),
              })),
          ];
        });
        return [...swaps, ...bought, ...sources].flatMap(({ some, asks, says }) => {
          const least = Object.fromEntries(Object.keys(asks).map((field) => [field, 1]));
          return decideTrade(act, { ...some, ...least }, exposed).ok
            ? [offer(some, says, VISITOR_COMMONS, { action: some }, asks)]
            : [];
        });
      }),
      ...state.trades.flatMap((trade) => {
        const { tradeId, give, want } = trade;
        const said = (side: TradeSide) =>
          isTradeAmount(side)
            ? `${side.quantity} ${unitsOf(side.kind, side.quantity)}`
            : (nameOf(side.objectId) ?? "something you have not seen");
        const goods = `${said(give)} for ${said(want)}`;
        const byVisitor = isVisitorTradeOffer(trade);
        if (byVisitor && trade.personaId === personaId)
          return open({ kind: "trade-withdraw", tradeId }, `withdraw your offer of ${goods}`);
        const from = byVisitor
          ? (names.get(trade.personaId) ?? "another visitor")
          : (names.get(trade.actorId) ?? "a resident");
        return [
          ...open({ kind: "trade-accept", tradeId }, `accept the offer of ${goods} from ${from}`),
          ...open({ kind: "trade-decline", tradeId }, `decline the offer of ${goods} from ${from}`),
        ];
      }),
    ];
  }),
  reads({ payload }, { behavior, world, personaId }) {
    const action = payload.action as VisitorTradeAction;
    // A carried item may be named by a handle that only the full scene can resolve.
    if (
      action.kind === "trade-offer" &&
      !(
        isBuiltInKind(action.give) &&
        isBuiltInKind(action.want) &&
        action.giveQuantity !== undefined &&
        action.wantQuantity !== undefined
      )
    )
      return undefined;
    const open =
      action.kind === "trade-accept"
        ? world.trades?.find(({ tradeId }) => tradeId === action.tradeId)
        : undefined;
    // Goods from someone's hands may be divided, which makes a thing, and go with all in them: the
    // world is read whole.
    const poured = (side: TradeSide) => isTradeAmount(side) && isBuiltInKind(side.kind);
    if (open && !(poured(open.give) && poured(open.want))) return undefined;
    return visitorGoods(behavior, world, personaId, action);
  },
  // Trade actions need no commons policy or role: any joined visitor may trade what they have.
  run(act, { commons }) {
    const decision = decideTrade(act, commons);
    return recordFact(
      act,
      decision,
      decision.ok ? { receipt: { actText: tradeResult(act, decision.fact) } } : {},
    );
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseVisitorTradeFact, applyVisitorTradeFact),
  },
};
