import { amountKind, heldForSomeone, parseVisitorAmountFact } from "@clockgrove/domain";
import {
  actingHolder,
  applyVisitorAmountFact,
  type ClashAction,
  clashChoices,
  countedAmounts,
  countedHandle,
  decideVisitorAmount,
  divisibleAmount,
  heldAmounts,
  mostVisitorAmount,
  prepareClash,
  usableResource,
  type VisitorAmountAction,
  type VisitorAmountAsk,
  visitorDark,
  withAmounts,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../act.js";
import { confirmationOf, confirming } from "../confirming.js";
import { actsOfAmounts, actsOfMove, recoverActs } from "../deeds.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordAmounts, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { applyGift, offerGift, propose } from "../gifts.js";
import { goodsName, goodsResults, recipientName } from "../goods-results.js";
import { keptDenial } from "../holding-for.js";
import {
  guardedPickup,
  handsMap,
  movePossessions,
  moveThing,
  refusedMovement,
} from "../mobility.js";
import { missingRequirement } from "../needs.js";
import { giftTakers, offer, offersFrom, type SceneThing } from "../offers.js";
import { decodeAction, holdsOnly, joined } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    amounts: {
      readonly amount: VisitorAmountAction | ClashAction;
      readonly confirmCommandId?: string;
    };
  }
}

const AMOUNT_ACTION_FIELDS: Readonly<
  Record<(VisitorAmountAction | ClashAction)["kind"], readonly string[]>
> = {
  "amount-clash": ["id"],
  "amount-divide": ["objectId", "quantity"],
  "amount-join": ["objectId", "withObjectId"],
  "amount-single": ["objectId"],
  "amount-give": ["objectId", "quantity", "to"],
  "amount-make": ["recipeId", "times"],
};

/** What an act on amounts is judged by: the hands, roles and company of the visitor whose act it is. */
function judging(act: VisitorAct) {
  const { holdings } = act.locked;
  if (!holdings) throw new TypeError("visitor inventory unavailable");
  const visitor = {
    ...act,
    resident: actingHolder(act).kind === "character",
    roles: act.request.authorityDecision.inputs.roles,
    presentPersonas: holdings.presentPersonas,
  };
  const map = handsMap(act.installed);
  return [act.behavior.policy, map, act.current, visitor] as const;
}

export const amountsFamily: VisitorFamily<"amounts"> = {
  id: "amounts",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  perceived: true,
  checksGuards: true,
  decode({ payload }) {
    const { confirmCommandId: _, ...rest } = payload;
    if (!holdsOnly(rest, "action")) return undefined;
    const amount = decodeAction<VisitorAmountAction | ClashAction>(
      AMOUNT_ACTION_FIELDS,
      payload.action,
      (field, value) =>
        field === "quantity" || field === "times"
          ? Number.isSafeInteger(value) && (value as number) > 0
          : typeof value === "string",
    );
    if (amount?.kind === "amount-clash" || amount?.kind === "amount-make")
      return joined({ amount, ...confirmationOf(payload) });
    return amount && holdsOnly(payload, "action") ? joined({ amount }) : undefined;
  },
  offers: offersFrom((scene) => {
    const { act, behavior, things } = scene;
    if (!behavior.amounts) return [];
    const judged = judging(act);
    // Judge the underlying heaps, but publish the same handles as the look.
    const objects = new Map(things.map(({ id, objectId }) => [id, objectId]));
    const object = (id: string) => objects.get(id) ?? id;
    const mostOf = (ask: VisitorAmountAsk) =>
      mostVisitorAmount(
        ...judged,
        ask.kind === "amount-make"
          ? ask
          : {
              ...ask,
              objectId: object(ask.objectId),
              ...(ask.kind === "amount-give" && { to: object(ask.to) }),
            },
      );
    const open = (
      action: Extract<VisitorAmountAction, { kind: "amount-join" | "amount-single" }>,
      says: string,
    ) =>
      decideVisitorAmount(...judged, {
        ...action,
        objectId: object(action.objectId),
        ...(action.kind === "amount-join" && { withObjectId: object(action.withObjectId) }),
      }).ok
        ? [offer(action, says, VISITOR_COMMONS, { action })]
        : [];
    // As in a look, only what is in the visitor's own hands, and they can count, is told by number.
    const counted = new Map<string, string>(
      countedAmounts(behavior, act.current, act.personaId, (thing) =>
        countedHandle(judged[1], act.state, act, thing),
      ).map(({ id, count, unit }) => [id, `${count} ${unit}`]),
    );
    const told = ({ id, name }: SceneThing) =>
      counted.has(id) ? `${name} (${counted.get(id)})` : name;
    // Dividing leaves many alike, which no words tell apart: two of them stand for all, and can be
    // joined, so what is judged under the lock grows with how many differ and not with how many lie here.
    const alike = new Map<string, number>();
    const amounts = things.filter((thing) => {
      const { held, loose, description, entity } = thing;
      if (!amountKind(behavior, divisibleAmount(entity)?.kind)) return false;
      const { archetypeId } = entity;
      const key = JSON.stringify([held, loose, archetypeId, told(thing), description]);
      const before = alike.get(key) ?? 0;
      alike.set(key, before + 1);
      return before < 2;
    });
    const takers = giftTakers(scene);
    return [
      ...Array.from(clashChoices(...judged), ({ id, says }) => {
        const action = { kind: "amount-clash", id } as const;
        return offer(action, says, VISITOR_COMMONS, { action });
      }),
      ...amounts.flatMap((thing) => {
        const { id, held, entity } = thing;
        const { kind, quantity: count } = divisibleAmount(entity)!;
        const some = (
          action: Exclude<VisitorAmountAsk, { kind: "amount-make" }>,
          says: string,
          amount: string,
        ) => {
          const most = mostOf(action);
          if (most === 0) return [];
          return [
            offer(
              action,
              says,
              VISITOR_COMMONS,
              { action },
              {
                quantity: {
                  kind: "amount",
                  omitted: action.kind === "amount-give" ? "ask" : "one",
                  label: "units",
                  singular: "unit",
                  says: amount,
                  // The most would tell how many there are to one who has not counted them.
                  most: counted.has(id) ? most : Number.MAX_SAFE_INTEGER,
                },
              },
            ),
          ];
        };
        return [
          ...some(
            { kind: "amount-divide", objectId: id },
            `divide some off from ${told(thing)}`,
            "how many they divide off",
          ),
          ...open(
            { kind: "amount-single", objectId: id },
            `single one out from ${told(thing)}, to stand apart as an individual`,
          ),
          ...amounts
            .filter((other) => other !== thing && divisibleAmount(other.entity)!.kind === kind)
            .flatMap((other) =>
              open(
                { kind: "amount-join", objectId: id, withObjectId: other.id },
                divisibleAmount(other.entity)?.capacity === undefined
                  ? `put all of ${told(thing)} in with ${told(other)}`
                  : `put as much of ${told(thing)} as fits in with ${told(other)}`,
              ),
            ),
          // The only one there is goes whole, as any other thing is given.
          ...(held && count > 1 ? takers : []).flatMap((taker) =>
            some(
              { kind: "amount-give", objectId: id, to: taker.id },
              `give some of ${told(thing)} to ${taker.name}`,
              "how many they give",
            ),
          ),
        ];
      }),
      ...(behavior.amounts.recipes ?? []).flatMap(({ id: recipeId, name, makes, uses }) => {
        const action = { kind: "amount-make", recipeId } as const;
        const most = mostOf(action);
        if (most === 0) return [];
        // A batch limit can count both ingredients and the space left in a receiving vessel.
        const known = heldAmounts(act.current, act.personaId).every((thing) => {
          const kind = usableResource(act.state, thing)!.kind;
          return (
            (!uses.some((need) => need.kind === kind) && kind !== makes.kind) ||
            countedHandle(judged[1], act.state, act, thing) !== undefined
          );
        });
        const unit = amountKind(behavior, makes.kind);
        const made = unit ? (makes.quantity === 1 ? unit.one : unit.many) : makes.kind;
        return [
          offer(
            action,
            `make ${name} from what you hold`,
            VISITOR_COMMONS,
            { action },
            {
              times: {
                kind: "amount",
                omitted: "one",
                label: "times",
                singular: "time",
                says: `how many times they make it, ${makes.quantity} ${made} each time`,
                most: known ? most : Number.MAX_SAFE_INTEGER,
              },
            },
          ),
        ];
      }),
    ];
  }),
  run(act, { amount, confirmCommandId }) {
    const { holdings, visitorAnchor: anchor } = act.locked;
    if (!holdings || !anchor) throw new TypeError("visitor inventory unavailable");
    const held = { ok: true, holdings, anchor } as const;
    const { behavior, policy, installed, personaId } = act;
    if (amount.kind === "amount-clash") {
      const fight = prepareClash(...judging(act), amount.id);
      if (!fight.ok) return recordAmounts(act, fight);
      const confirm = confirming(act, amount, confirmCommandId !== undefined);
      if (!confirm.matches()) return confirm.mismatch();
      if (!confirmCommandId) return confirm.warn(fight.says);
      const settled = fight.commit(act.locked.document.randomState, act.locked.exploreOutcome);
      return recordAmounts(act, settled, {
        receipt: {
          clash: settled.receipt,
          actText: goodsResults["amount-clash"](
            goodsName(act, settled.receipt.left),
            goodsName(act, settled.receipt.right),
          ),
        },
        ...(settled.randomState && { randomState: settled.randomState }),
      });
    }
    const judged = judging(act);
    const decision = decideVisitorAmount(...judged, amount);
    if (!decision.ok) return recordAmounts(act, decision);
    const change = decision.fact.changes[0];
    const [given] = decision.hands;
    const units = change
      ? change.type === "amount.made"
        ? change.payload.made
        : change.payload
      : divisibleAmount(act.state.entities.find((e) => e.objectId === given!.objectId)!)!;
    const made =
      change?.type === "amount.divided"
        ? change.payload.objectId
        : change?.type === "amount.made"
          ? change.payload.made.objectId
          : undefined;
    const goods = goodsName(act, units);
    const split = () => {
      if (change?.type !== "amount.divided") throw new TypeError("Expected a divided amount");
      const { fromObjectId } = change.payload;
      const source = act.state.entities.find((thing) => thing.objectId === fromObjectId)!;
      if (!countedHandle(judged[1], act.state, act, source)) return goodsResults["amount-divide"]();
      const rest = decision.state.entities.find((thing) => thing.objectId === fromObjectId)!;
      return goodsResults["amount-divide"](goods, goodsName(act, divisibleAmount(rest)!));
    };
    const actText =
      given?.kind === "give"
        ? goodsResults["amount-give"](
            goods,
            given.recipient.kind === "persona",
            recipientName(act, given.recipient),
          )
        : change?.type === "amount.made"
          ? goodsResults["amount-make"](goods)
          : change?.type === "amount.joined"
            ? goodsResults["amount-join"](goods)
            : change?.type === "amount.divided" && change.payload.name
              ? goodsResults["amount-single"](goods, change.payload.name)
              : split();
    const record = {
      receipt: { actText, ...(made !== undefined && { made }) },
      acts: actsOfAmounts({ ...act, after: decision.state }, held, decision.fact.changes),
    };
    for (const deed of record.acts?.deeds ?? []) {
      if (deed.kind !== "took" || deed.allowed || !deed.thingId) continue;
      const denial = guardedPickup(act, deed.thingId);
      if (denial) return denial;
    }
    if (amount.kind === "amount-make") {
      const last = confirming(act, amount, confirmCommandId !== undefined).usingUp(
        decision.fact.changes.flatMap(({ type, payload }) =>
          type === "amount.made" ? payload.used : [],
        ),
      );
      if (last) return last;
    }

    if (given?.kind !== "give") return recordAmounts(act, decision, record);
    if (heldForSomeone(act.state, given.objectId)) return recordAmounts(act, keptDenial);
    // All of a thing is given as any other thing is.
    if (decision.fact.changes.length === 0) {
      const denial = missingRequirement(act, { kind: "pickup", objectId: given.objectId });
      if (denial) return denial;
      const giving: VisitorAct = {
        ...act,
        append: (type, payload, record) =>
          act.append(type, payload, { ...record, receipt: { ...record?.receipt, actText } }),
      };
      return given.recipient.kind === "persona"
        ? offerGift(giving, held, given)
        : moveThing(giving, held, given);
    }
    return recordAmounts(act, decision, record, (state) => {
      const holder = { kind: "persona", personaId } as const;
      const own = { objectId: given.objectId, holder };
      const possessions = [...holdings.possessions, own];
      const giver = { ...held, holdings: { ...holdings, possessions } };
      // The part given is a thing of its own only now, so it is named now.
      const named = {
        ...withAmounts(
          policy,
          behavior.policy.amounts,
          state,
          !visitorDark(policy, act.spaceId, act.state, act.senses),
        ),
        spaces: policy.spaces,
      };
      const giving = { ...act, state, policy: named, installed: { ...installed, policy: named } };
      if (given.recipient.kind === "persona") {
        const offered = propose(giving, giver, given);
        if ("outcome" in offered) return offered;
        const pickup = { kind: "pickup" as const, objectId: given.objectId };
        const movement = movePossessions(giving, held, pickup);
        if (!movement.ok) return refusedMovement(movement);
        return {
          ...movement,
          next: applyGift(movement.next, { kind: "gift", action: "offer", gift: offered.gift }),
          payload: { ...movement.payload, offered: offered.gift },
        };
      }
      const movement = movePossessions(giving, giver, given);
      if (!movement.ok) return refusedMovement(movement);
      const acts = actsOfMove({ ...giving, after: movement.next }, giver, given);
      return { ...movement, payload: { ...movement.payload, ...acts } };
    });
  },
  // For every family that records such a fact.
  recover: recoverActs,
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseVisitorAmountFact, applyVisitorAmountFact),
  },
};
