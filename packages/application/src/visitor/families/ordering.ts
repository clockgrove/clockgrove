import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import {
  ORDER_WORDS,
  type OrderEventData,
  orderThings,
  reduceWorldEvent,
  type WorldState,
  withinLife,
} from "@clockgrove/domain";
import {
  type AskedOrder,
  type AskedTask,
  decideDetention,
  decideOrder,
  decideQuestion,
  LATER_MS,
  orderNames,
  orderReport,
  resolveVisitorTarget,
  usesVisitorHandles,
  validSpeechText,
  wordWaits,
} from "@clockgrove/kernel";
import type { WorldCommandAppend } from "../../world-command/types.js";
import { answeredNo, heldBy, refused, stayingToHelp, type VisitorAct } from "../act.js";
import { causedEvents } from "../causing.js";
import { VISITOR_TRANSITION } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { installedMap } from "../mobility.js";
import { offer, offersFrom } from "../offers.js";
import { holdsOnly, isRecord, joined, textsIn } from "../reading.js";

const ORDER = "visitor.order";
const QUESTION = "visitor.question";
const DETAIN = "visitor.detain";
const HEAR = "visitor.hear";

type Ordering =
  | { readonly kind: "order"; readonly characterId: ObjectId; readonly order: AskedOrder }
  | { readonly kind: "question" | "detain"; readonly characterId: ObjectId }
  | { readonly kind: "hear" };

declare module "../family.js" {
  interface VisitorFamilies {
    ordering: { readonly ordering: Ordering };
  }
}

/** A word for a place, a thing or someone far off: an id or a name, as the visitor knows it. */
const called = (value: unknown): value is string =>
  validSpeechText(value) && value.trim() === value;

function decodeTask(value: unknown): AskedTask | undefined {
  if (!isRecord(value) || !called(value.objectId)) return undefined;
  const { kind, objectId, text } = value;
  const fields = Object.keys(value).length;
  if ((kind === "find" || kind === "take") && fields === 2) return { kind, objectId };
  return kind === "tell" && fields === 3 && validSpeechText(text)
    ? { kind, objectId, text }
    : undefined;
}

/** The character a visitor names, as they find them where they stand. */
function found(act: VisitorAct, characterId: ObjectId) {
  return usesVisitorHandles(act.policy)
    ? resolveVisitorTarget(act.policy, act.current, act, characterId)
    : ({ ok: true, objectId: characterId } as const);
}

/** Records what the act did to orders, and tells its visitor what was said. */
function told(
  act: VisitorAct,
  events: readonly OrderEventData[],
  answer: { readonly characterId?: string; readonly outcome: string; readonly reason: string },
): WorldCommandAppend {
  const lifecycle = causedEvents(act, act.state, events);
  return act.append(VISITOR_TRANSITION, null, {
    lifecycle,
    changed: lifecycle.reduce<WorldState>(reduceWorldEvent, act.state),
    remaining: act.locked.document.schedules,
    receipt: { answer },
  });
}

/**
 * Sending a character to do something elsewhere, and what others and the giver do about whoever
 * carries the order or its word ([orders](../../../../kernel/docs/orders.md)). The world's own clock
 * takes every step between; these acts only begin one, hold it up, or hear what came back.
 */
export const orderingFamily: VisitorFamily<"ordering"> = {
  id: "ordering",
  commands: [ORDER, QUESTION, DETAIN, HEAR],
  events: [],
  decode({ type, payload, installed }) {
    if (!installed.spaceDefinitions) return undefined;
    if (type === HEAR)
      return holdsOnly(payload) ? joined({ ordering: { kind: "hear" } }) : undefined;
    if (type !== ORDER) {
      if (!holdsOnly(payload, "characterId")) return undefined;
      const characterId = decodeOpaqueId(payload.characterId, "ObjectId");
      return joined({ ordering: { kind: type === DETAIN ? "detain" : "question", characterId } });
    }
    if (!holdsOnly(payload, "characterId", "place", "task", "word")) return undefined;
    const characterId = decodeOpaqueId(payload.characterId, "ObjectId");
    const { place } = payload;
    const task = decodeTask(payload.task);
    const word = ORDER_WORDS.find((each) => each === payload.word);
    // A thing sent for comes back in the hands of whoever fetched it.
    if (!called(place) || !task || !word || (task.kind === "take" && word !== "return"))
      return undefined;
    return joined({ ordering: { kind: "order", characterId, order: { place, task, word } } });
  },
  // An order names a place and things that are not here, which no list of what is here can offer.
  offers: offersFrom(({ act, things, state, personaId, spaceId }) => {
    const orders = state.orders ?? [];
    const waits = orders.some(
      (order) => order.personaId === personaId && wordWaits(state, order, spaceId),
    );
    return [
      ...(waits ? [offer({ kind: "hear" }, "hear the word that came for you", HEAR, {})] : []),
      ...things.flatMap(({ id, name, objectId }) =>
        decideQuestion(act.policy, state, visitorOf(act), objectId).ok
          ? [
              offer(
                { kind: "question", characterId: id },
                `ask ${name} what errand they are on`,
                QUESTION,
                { characterId: id },
              ),
              ...(decideDetention(act.policy, state, visitorOf(act), objectId).ok
                ? [
                    offer({ kind: "detain", characterId: id }, `keep ${name} here`, DETAIN, {
                      characterId: id,
                    }),
                  ]
                : []),
            ]
          : [],
      ),
    ];
  }),
  reads({ payload }, { policy, personaId, world }) {
    const { task, characterId } = payload;
    return {
      named: [
        ...textsIn(characterId),
        ...(isRecord(task) && typeof task.objectId === "string"
          ? orderNames(policy, task.objectId)
          : []),
        ...(world.orders ?? [])
          .filter((order) => order.personaId === personaId || order.carrierId === characterId)
          .flatMap(orderThings),
      ],
    };
  },
  run(act, { ordering }) {
    const { state, policy, personaId, spaceId, commandId } = act;
    if (ordering.kind === "hear") {
      const waiting = (state.orders ?? []).filter(
        (order) => order.personaId === personaId && wordWaits(state, order, spaceId),
      );
      if (waiting.length === 0)
        return refused({ code: "no-word", reason: "No word has come for you here." });
      return told(
        act,
        waiting.map(({ orderId, carrierId }) => ({
          type: "order.reported",
          payload: { orderId, objectId: carrierId, spaceId },
        })),
        { outcome: "heard", reason: waiting.map((order) => orderReport(policy, order)).join(" ") },
      );
    }
    const at = found(act, ordering.characterId);
    if (!at.ok) return refused(at);
    const { objectId } = at;
    const { characterId } = ordering;
    if (ordering.kind === "order") {
      const held = heldBy(act);
      if (!held.ok) return held.refusal;
      const decided = decideOrder(
        installedMap(act.installed),
        act.current,
        visitorOf(act),
        objectId,
        ordering.order,
        commandId,
      );
      // Of a place they know no way to, it is they who say so.
      if (!decided.ok)
        return decided.code === "unknown-space"
          ? answeredNo(act, characterId, decided, true)
          : answeredNo(act, characterId, decided);
      const staying = stayingToHelp(act, objectId, characterId);
      if (staying) return staying;
      const { order, says } = decided;
      return told(
        act,
        [{ type: "order.given", payload: { orderId: commandId, objectId, spaceId, order } }],
        { characterId, outcome: "sent", reason: says },
      );
    }
    const decided =
      ordering.kind === "question"
        ? decideQuestion(policy, state, visitorOf(act), objectId)
        : decideDetention(policy, state, visitorOf(act), objectId);
    if (!decided.ok) return answeredNo(act, characterId, decided);
    const { order, says } = decided;
    const about = { orderId: order.orderId, objectId, spaceId };
    if ("reported" in decided && decided.reported)
      return told(act, [{ type: "order.reported", payload: about }], {
        characterId,
        outcome: "heard",
        reason: says,
      });
    const nextAt = order.nextAt!;
    return told(
      act,
      [
        {
          type: "order.held",
          payload:
            ordering.kind === "question"
              ? { ...about, cause: "questioned", nextAt: withinLife(order, nextAt + LATER_MS) }
              : { ...about, cause: "kept", personaId, nextAt },
        },
      ],
      { characterId, outcome: ordering.kind === "question" ? "answered" : "kept", reason: says },
    );
  },
};

const visitorOf = ({ request, locked, personaId, spaceId, senses }: VisitorAct) => ({
  personaId,
  spaceId,
  senses,
  roles: request.authorityDecision.inputs.roles,
  presentPersonas: locked.holdings?.presentPersonas ?? [],
});
