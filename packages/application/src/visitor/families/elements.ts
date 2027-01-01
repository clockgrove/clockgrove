import { sentenceName } from "@clockgrove/contracts";
import { heldToHeat, parseVisitorElementFact } from "@clockgrove/domain";
import {
  applyVisitorElementFact,
  decideVisitorElement,
  elementOutcomes,
  identifiableItem,
  isAsh,
  perceiveVisitorElements,
  usableProperty,
  type VisitorElementAction,
  visitorBodySenses,
  visitorInventory,
  visitorItemById,
  visitorRoomSight,
} from "@clockgrove/kernel";
import { settling } from "../act.js";
import { confirmationOf, confirming, withoutConfirmation } from "../confirming.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { actThing, type Work, witnessedWork, work } from "../handling.js";
import { lessonResults } from "../lesson-results.js";
import { offer, offersFrom, type VisitorOffer } from "../offers.js";
import { decodeAction, holdsOnly, isRecord, joined } from "../reading.js";
import { atRecordedTime } from "../recorded.js";

declare module "../family.js" {
  interface VisitorFamilies {
    elements: { readonly element: VisitorElementAction; readonly confirmCommandId?: string };
  }
}

export const elementsFamily: VisitorFamily<"elements"> = {
  id: "elements",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  perceived: true,
  decode({ payload }) {
    const { action } = payload;
    if (!holdsOnly(withoutConfirmation(payload), "action") || !isRecord(action)) return;
    const element = decodeAction<VisitorElementAction>(
      {
        pour: "into" in action ? ["objectId", "into"] : ["objectId"],
        hold: ["objectId", "targetId"],
      },
      action,
      (_, value) => typeof value === "string" && value.length > 0,
    );
    return element && joined({ element, ...confirmationOf(payload) });
  },
  reads: (_, { world }) => (world.structure ? undefined : { localVisitors: true }),
  offers: offersFrom(({ state, things, act }) => {
    const { elements } = state;
    if (!elements) return [];
    const offers: VisitorOffer[] = [];
    const add = (action: VisitorElementAction, says: string) =>
      offers.push(offer(action, says, VISITOR_COMMONS, { action }));
    for (const source of things) {
      if (!source.held || isAsh(act.state, source.objectId)) continue;
      const reading = elements.things[source.objectId];
      const objectId = source.id;
      const pour = reading?.amount;
      const hot =
        reading?.heat === "burning" ||
        (usableProperty(act.state, visitorItemById(act.policy, source.objectId), "light")?.flame ===
          true &&
          act.senses.burning.includes(source.objectId));
      if (!pour && !hot) continue;
      const name = sentenceName(source.item);
      if (pour) add({ kind: "pour", objectId }, `pour ${name} onto the ground`);
      for (const target of things) {
        if (target === source) continue;
        if (pour)
          add(
            { kind: "pour", objectId, into: target.id },
            `pour ${name} onto ${sentenceName(target.item)}`,
          );
        if (hot && elements.things[target.objectId] && !isAsh(act.state, target.objectId))
          add(
            { kind: "hold", objectId, targetId: target.id },
            `hold ${name} to ${sentenceName(target.item)}`,
          );
      }
    }
    return offers;
  }),
  run(act, { element, confirmCommandId }) {
    const decision = decideVisitorElement(
      act.behavior.policy,
      act.policy,
      act.current,
      act,
      element,
    );
    if (!decision.ok) return recordFact(act, decision);
    const warning = confirming(act, element, confirmCommandId !== undefined).falls(
      decision.forecast,
      decision.caught ? "This will set the target on fire. It can burn to ash." : undefined,
    );
    if (warning) return warning;
    const contact = decision.fact.act;
    const acts =
      contact.kind === "hold"
        ? work(act, "held to", contact.targetId, contact.objectId)
        : work(act, "poured onto", contact.into, contact.objectId, "the ground");
    const senses = visitorBodySenses(act.policy);
    const sight =
      visitorRoomSight(act.policy, act.spaceId, act.state, act.senses).visible ||
      visitorRoomSight(act.policy, act.spaceId, decision.state, act.senses).visible;
    const held = visitorInventory(act.current.possessions, act.personaId);
    const outcomes = elementOutcomes(act.state, decision.state, contact);
    const flame = outcomes.find((outcome) => outcome.flame !== undefined);
    const elementOutcomesSeen = outcomes.flatMap((result) => {
      if (
        act.policy.secretElements?.has(result.subject) ||
        act.policy.secretElements?.has(contact.objectId)
      )
        return [];
      const inHand = held.some((id) => id === result.subject);
      const item = identifiableItem(act.policy, act, result.subject, sight, inHand);
      if (item) {
        const name = (initial?: boolean) => sentenceName(item, initial);
        if (sight && !result.touchOnly) return [result.words(name)];
        if (inHand && senses.includes("touch") && result.touch) return [result.touch(name)];
      }
      if (result.splash && senses.includes("hearing")) return ["You hear a splash."];
      return [];
    });
    return recordFact(act, decision, {
      receipt: {
        actText:
          contact.kind === "hold"
            ? lessonResults.hold(actThing(act, contact.objectId), actThing(act, contact.targetId))
            : lessonResults.pour(
                actThing(act, contact.objectId),
                contact.into ? actThing(act, contact.into) : "the ground",
              ),
        ...(elementOutcomesSeen.length && { elementOutcomes: elementOutcomesSeen }),
      },
      perceive: true,
      acts,
      ...((act.policy.standingSounds?.length || flame) && {
        settlement: {
          ...settling(act),
          action: { kind: "use", after: decision.state },
          ...(flame &&
            !act.policy.secretElements?.has(contact.objectId) && {
              flame: { target: flame.subject, burning: !!flame.flame },
            }),
        },
      }),
    });
  },
  recover(event) {
    const contact = heldToHeat(event.payload);
    if (!contact) return witnessedWork(event);
    const { work } = event.payload as { work?: Work };
    const { type, eventId, commandId } = event;
    return atRecordedTime(
      event,
      witnessedWork(event, (state, policy, options) =>
        perceiveVisitorElements(
          state,
          { type, eventId, commandId, contact, ...(work && { work }) },
          policy,
          options,
        ),
      )!,
    );
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseVisitorElementFact, applyVisitorElementFact),
  },
};
