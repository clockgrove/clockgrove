import { placeOfSpace, withContents } from "@clockgrove/domain";
import {
  applyRecall,
  decideRecall,
  type RecallRequest,
  recallChoices,
  recallFactOf,
  recallRequestOf,
  selectRecall,
  withAmounts,
} from "@clockgrove/kernel";
import { heldBy } from "../act.js";
import { VISITOR_COMMONS, VISITOR_MOBILITY } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { thing as actThing, exchange } from "../handling.js";
import { handsMap } from "../mobility.js";
import { offer, offersFrom } from "../offers.js";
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
  offers: offersFrom(({ act, state }) => {
    return recallChoices(handsMap(act.installed), state, act).map(({ item, id }) => {
      const action = { kind: "recall", objectId: id };
      return {
        ...offer(action, `call back ${item.name}`, VISITOR_MOBILITY, { action }),
        elsewhere: { id, name: item.name },
      };
    });
  }),
  run(act, { recall }) {
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    const other = act.locked.recallElsewhere;
    if (other && act.state.place) {
      const entities = [...act.state.entities, ...other.entities];
      const visitors = [...(act.state.visitors ?? []), ...other.visitors];
      const view = { ...act.state, entities, visitors };
      const map = handsMap(act.installed);
      const selected = selectRecall(
        { ...map, ...withAmounts(map, act.behavior.policy.amounts, view) },
        view,
        act,
        recall,
      );
      if (!selected.ok) return recordFact(act, selected);
      const { thing, shared } = selected;
      const { last, spaceId: home } = thing.carriage!;
      const source = placeOfSpace(act.behavior.policy, thing.spaceId);
      const destination = placeOfSpace(act.behavior.policy, home);
      if (
        source &&
        destination &&
        (source.placeId !== act.state.place.placeId || destination !== source)
      ) {
        const root = selected.outer;
        const carrier = visitors.find((v) => v.personaId === last && v.spaceId);
        if (carrier?.principalId === act.principalId || (!root.heldBy && carrier))
          return recordFact(act, {
            ok: false,
            code: "not-held",
            reason: "There is nothing to call back by that name.",
          });
        const moving = withContents(entities, [thing.objectId]);
        const fact: RecallRequest = {
          kind: "recall-request",
          principalId: act.principalId,
          worldMembershipId: act.worldMembershipId,
          personaId: act.personaId,
          spaceId: act.spaceId,
          from: thing.spaceId,
          home,
          objectId: thing.objectId,
          last: last!,
          held: !!root.heldBy,
          shared,
          roles: act.request.authorityDecision.inputs.roles,
          known: act.senses.discoveries
            .filter((d) => d.personaId === act.personaId && moving.has(d.objectId))
            .map((d) => d.objectId),
        };
        return recordFact(
          act,
          { ok: true, state: act.state, fact },
          {
            announced: true,
            receipt: { actText: `You called for ${actThing(act, fact.objectId)} to be returned.` },
          },
        );
      }
    }
    const decision = decideRecall(
      handsMap(act.installed),
      act.state,
      act,
      act.request.authorityDecision.inputs.roles,
      recall,
    );
    return recordFact(
      act,
      decision,
      decision.ok
        ? {
            acts: exchange(act, decision.fact.objectId),
            receipt: { actText: `You recalled ${actThing(act, decision.fact.objectId)}.` },
          }
        : {},
    );
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(
        state,
        payload,
        (value) =>
          recallFactOf(value) ??
          recallRequestOf(value) ??
          (isRecord(value) && value.kind === "recall-missed"
            ? { kind: "recall-missed" as const }
            : undefined),
        (before, fact) => (fact.kind === "recalled" ? applyRecall(before, fact) : before),
      ),
  },
};
