import { parseVisitorAmountFact } from "@clockgrove/domain";
import {
  applyVisitorAmountFact,
  decideVisitorAmount,
  type VisitorAmountAction,
  withAmounts,
} from "@clockgrove/kernel";
import { VISITOR_COMMONS } from "../events.js";
import { recordAmounts, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { heldByActor, movePossessions, moveThing, refusedMovement } from "../mobility.js";
import { decodeAction, holdsOnly, joined } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    amounts: { readonly amount: VisitorAmountAction };
  }
}

const AMOUNT_ACTION_FIELDS: Readonly<Record<VisitorAmountAction["kind"], readonly string[]>> = {
  "amount-divide": ["objectId", "quantity"],
  "amount-join": ["objectId", "withObjectId"],
  "amount-single": ["objectId"],
  "amount-give": ["objectId", "quantity", "to"],
  "amount-make": ["recipeId", "times"],
};

export const amountsFamily: VisitorFamily<"amounts"> = {
  id: "amounts",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  decode({ payload }) {
    if (!holdsOnly(payload, "action")) return undefined;
    const amount = decodeAction<VisitorAmountAction>(
      AMOUNT_ACTION_FIELDS,
      payload.action,
      (field, value) =>
        field === "quantity" || field === "times"
          ? Number.isSafeInteger(value) && (value as number) > 0
          : typeof value === "string",
    );
    return amount && joined({ amount });
  },
  run(act, { amount }) {
    const { holdings, visitorAnchor: anchor } = act.locked;
    if (!holdings || !anchor) throw new TypeError("visitor inventory unavailable");
    const held = { ok: true, holdings, anchor } as const;
    const { behavior, current, policy, installed, personaId } = act;
    const map = {
      ...policy,
      ...(installed.facts && { facts: installed.facts }),
      spaceDefinitions: installed.spaceDefinitions ?? [],
    };
    const visitor = {
      ...act,
      roles: act.request.authorityDecision.inputs.roles,
      presentPersonas: holdings.presentPersonas,
    };
    const decision = decideVisitorAmount(behavior.policy, map, current, visitor, amount);
    const made = decision.ok
      ? decision.fact.changes.flatMap(({ type, payload }) =>
          type === "amount.divided"
            ? [payload.objectId]
            : type === "amount.made"
              ? [payload.made.objectId]
              : [],
        )[0]
      : undefined;
    // The receipt names the new thing, so the player can carry, put down or give it.
    const record = made === undefined ? {} : { receipt: { made } };
    const [given] = decision.ok ? decision.hands : [];
    if (!decision.ok || given?.kind !== "give") return recordAmounts(act, decision, record);
    // All of a thing is given as any other thing is.
    if (decision.fact.changes.length === 0) return moveThing(act, held, given);
    return recordAmounts(act, decision, record, (state) => {
      const own = heldByActor(given.objectId, { personaId });
      const possessions = [...holdings.possessions, own];
      const giver = { ...held, holdings: { ...holdings, possessions } };
      // The part given is a thing of its own only now, so it is named now.
      const named = withAmounts(policy, behavior.policy.amounts, state);
      const giving = { ...act, state, policy: named, installed: { ...installed, policy: named } };
      const movement = movePossessions(giving, giver, given);
      return movement.ok ? movement : refusedMovement(movement);
    });
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseVisitorAmountFact, applyVisitorAmountFact),
  },
};
