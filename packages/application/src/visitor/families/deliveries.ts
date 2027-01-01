import {
  applyDeliveryFact,
  type DeliveryAction,
  parseDeliveryAction,
  parseDeliveryFact,
  sameHolder,
  visitorKey,
} from "@clockgrove/domain";
import {
  proposeOrAnswerDelivery,
  resolveVisitorParty,
  resolveVisitorSource,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../act.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { deliveryResult } from "../goods-results.js";
import { handsMap } from "../mobility.js";
import { carriedFinds, offer, offersFrom } from "../offers.js";
import { holdsOnly, joined } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    deliveries: { readonly commons: DeliveryAction };
  }
}

function resolved(act: VisitorAct, action: DeliveryAction): DeliveryAction | undefined {
  if (action.kind !== "delivery-offer") return action;
  const { policy, current } = act;
  const carried = carriedFinds(act);
  const thing = (id: string) =>
    resolveVisitorSource(policy, current, act, id) ??
    [...carried.values()].find((v) => v.id === id)?.item.id;
  const goods = (what: typeof action.promised) => {
    if ("kind" in what) return what;
    const objectId = thing(what.objectId);
    return objectId ? { objectId } : undefined;
  };
  const { other } = action;
  const objectId =
    other.kind === "character"
      ? resolveVisitorParty(policy, current, act, other.objectId)
      : undefined;
  const give = goods(action.promised);
  const inReturn = action.inReturn && goods(action.inReturn);
  const storeId = action.storeId && thing(action.storeId);
  if (
    !give ||
    (action.inReturn && !inReturn) ||
    (action.storeId && !storeId) ||
    (other.kind === "character" && !objectId)
  )
    return;
  return {
    ...action,
    other: objectId ? { kind: "character", objectId } : other,
    promised: give,
    ...(inReturn && { inReturn }),
    ...(storeId && { storeId }),
  };
}

export const deliveriesFamily: VisitorFamily<"deliveries"> = {
  id: "deliveries",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  perceived: true,
  decode({ payload }) {
    if (!holdsOnly(payload, "action")) return;
    const commons = parseDeliveryAction(payload.action);
    return commons && joined({ commons });
  },
  offers: offersFrom(({ state, act: { personaId } }) => {
    const me = { kind: "persona", personaId } as const;
    return (state.deliveries ?? []).flatMap((d) => {
      if (!sameHolder(me, d.debtor) && !sameHolder(me, d.creditor)) return [];
      const acts =
        d.acceptedAt !== undefined
          ? sameHolder(me, d.creditor)
            ? ["release"]
            : []
          : sameHolder(me, d[d.offeredBy])
            ? ["withdraw"]
            : ["accept", "decline"];
      return acts.map((name) => {
        const action = { kind: "delivery-" + name, deliveryId: d.deliveryId };
        return offer(action, name + " delivery " + d.deliveryId, VISITOR_COMMONS, { action });
      });
    });
  }),
  run(act, { commons }) {
    const action = resolved(act, commons);
    if (!action)
      return recordFact(act, {
        ok: false,
        code: "unavailable",
        reason: "That delivery cannot be agreed or changed now.",
      });
    const { state, spaceId, personaId } = act;
    const decision = proposeOrAnswerDelivery(
      {
        state,
        policy: act.behavior.policy,
        perception: act.perception?.policy,
        spaceId,
        by: { kind: "persona", personaId },
        map: handsMap(act.installed),
        roles: act.request.authorityDecision.inputs.roles,
        recipientKey: visitorKey(act),
      },
      action,
      act.commandId,
    );
    return recordFact(
      act,
      decision,
      decision.ok ? { receipt: { actText: deliveryResult(act, decision.fact) } } : {},
    );
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseDeliveryFact, applyDeliveryFact),
  },
};
