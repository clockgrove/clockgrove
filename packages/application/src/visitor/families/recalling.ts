import { decodeOpaqueId } from "@clockgrove/contracts";
import { applyRecall, decideRecall, recallChoices } from "@clockgrove/kernel";
import { heldBy } from "../act.js";
import { VISITOR_COMMONS, VISITOR_MOBILITY } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { handsMap } from "../mobility.js";
import { offer } from "../offers.js";
import { holdsOnly, isRecord, joined } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    recalling: { recall: string };
  }
}

export const recallingFamily: VisitorFamily<"recalling"> = {
  id: "recalling",
  commands: [VISITOR_MOBILITY],
  events: [VISITOR_COMMONS],
  perceived: true,
  decode({ installed, payload }) {
    const { action } = payload;
    if (
      installed.spaceDefinitions &&
      holdsOnly(payload, "action") &&
      isRecord(action) &&
      action.kind === "recall" &&
      Object.keys(action).length === 2 &&
      typeof action.objectId === "string"
    )
      return joined({ recall: action.objectId });
    return undefined;
  },
  offers({ act, state }) {
    return recallChoices(handsMap(act.installed), state, act).map(({ item, id }) => {
      const action = { kind: "recall", objectId: id };
      return offer(action, `call back ${item.name}`, VISITOR_MOBILITY, { action });
    });
  },
  run(act, { recall }) {
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    return recordFact(
      act,
      decideRecall(
        handsMap(act.installed),
        act.state,
        act,
        act.request.authorityDecision.inputs.roles,
        recall,
      ),
    );
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(
        state,
        payload,
        (fact) => {
          if (!isRecord(fact) || fact.kind !== "recalled") return undefined;
          return {
            kind: "recalled" as const,
            objectId: decodeOpaqueId(fact.objectId, "ObjectId"),
            ...(fact.containerId !== undefined && {
              containerId: decodeOpaqueId(fact.containerId, "ObjectId"),
            }),
          };
        },
        applyRecall,
      ),
  },
};
