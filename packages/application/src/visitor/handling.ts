import { type PerceivedEvent, sentenceName } from "@clockgrove/contracts";
import { guestLabel, type VisitorIdentity } from "@clockgrove/domain";
import {
  bodyLimits,
  type MobilityAction,
  perceiveVisitorSpeech,
  sensesOf,
  visitorAudience,
  visitorItem,
  visitorItemById,
  visitorsOf,
} from "@clockgrove/kernel";
import type { Held, VisitorAct } from "./act.js";
import type { SettledAct } from "./deeds.js";
import type { PerceiveRecorded, RecordedVisitorEvent } from "./family.js";

type Handling = NonNullable<PerceivedEvent["handling"]>;

// The actor can recognise their own finds even when witnesses cannot.
export function actThing(act: VisitorAct, id: string, initial = false) {
  const item = visitorItemById(act.policy, id);
  const entity = act.state.entities.find((one) => one.objectId === id);
  const view = item && visitorItem(act.policy, act, item, true, entity);
  return view ? sentenceName(view, initial) : initial ? "Something" : "something";
}

// Discovery belongs to a visitor body. A watching character has only the public lit view,
// including a group's appearance, never the handler's private handle.
export function thing(act: VisitorAct, id: string, released?: SettledAct["after"]) {
  const item = visitorItemById(act.policy, id);
  if (!item) return "something";
  let entity = (released ?? act.state).entities.find((one) => one.objectId === id);
  // The journal clears the holder after the movement snapshot is taken.
  if (released && entity?.heldBy) {
    const { heldBy: _, ...loose } = entity;
    entity = loose;
  }
  return visitorItem(act.policy, undefined, item, true, entity)?.name || "something";
}

function person(act: VisitorAct, who: VisitorIdentity) {
  return visitorsOf(act.state).body(who)?.playerName ?? guestLabel(who.personaId) ?? "a visitor";
}

export function moveDetail(
  act: SettledAct,
  held: Held,
  action: Exclude<MobilityAction, { kind: "crossSpace" }>,
  asked?: string,
): Handling {
  const base = {
    name: asked ? thing(act, asked) : person(act, act),
    thing: thing(act, action.objectId, action.kind === "drop" ? act.after : undefined),
  };
  if (action.kind === "give") {
    const to = action.recipient;
    const other = held.holdings.presentRecipient;
    const recipient =
      to.kind === "character"
        ? thing(act, to.objectId)
        : other && other.recipientPersonaId === to.personaId
          ? person(act, {
              personaId: to.personaId,
              principalId: other.recipientPrincipalId,
              worldMembershipId: other.recipientWorldMembershipId,
            })
          : to.personaId === act.personaId
            ? person(act, act)
            : "a visitor";
    return { ...base, act: "gave", recipient };
  }
  if ("containerId" in action)
    return {
      ...base,
      act: action.kind === "placeInContainer" ? "put into" : "took out of",
      container: thing(act, action.containerId),
    };
  return { ...base, act: action.kind === "pickup" ? "picked up" : "dropped" };
}

/** Offers and calls are commons facts, without a move or its deed witnesses. */
export function exchange(act: VisitorAct, objectId: string, to?: VisitorIdentity) {
  if (!act.perception) return {};
  const { seen, reduced } = visitorAudience(
    act.state,
    act.spaceId,
    act,
    act.perception.policy,
    to ? objectId : undefined,
  );
  if (!seen.length && !reduced.length) return {};
  const handling: Handling = {
    act: to ? "offered" : "called back",
    name: person(act, act),
    thing: thing(act, objectId),
    ...(to && { recipient: person(act, to) }),
  };
  return { handling, exchange: { spaceId: act.spaceId, seen, reduced } };
}

/** The visible medium or gesture is public. A hidden hand never contributes a piece id. */
export function display(
  act: VisitorAct,
  detail: { act: "brought out"; thing: string } | { act: "showed" | "passed"; to: VisitorIdentity },
) {
  if (!act.perception) return {};
  const { seen, reduced, heard } = visitorAudience(
    act.state,
    act.spaceId,
    act,
    act.perception.policy,
  );
  const eyes = new Set([...seen, ...reduced]);
  const listeners = detail.act === "brought out" ? [] : heard.filter((id) => !eyes.has(id));
  if (!eyes.size && !listeners.length) return {};
  // Cover and sight rules may hide the recipient even from a witness of the gesture.
  const recipientSeen =
    detail.act === "brought out" || !seen.length
      ? undefined
      : visitorAudience(
          act.state,
          act.spaceId,
          { ...detail.to, policy: act.policy, senses: sensesOf(visitorsOf(act.state), detail.to) },
          act.perception.policy,
        ).seen;
  const handling: Handling = {
    act: detail.act,
    name: person(act, act),
    ...(detail.act === "brought out"
      ? { thing: detail.thing }
      : { thing: "something hidden", recipient: person(act, detail.to) }),
  };
  return {
    handling,
    exchange: {
      spaceId: act.spaceId,
      seen,
      reduced,
      ...(listeners.length && { heard: listeners }),
      ...(recipientSeen && { recipientSeen }),
    },
  };
}

export function placedDetail(
  act: VisitorAct,
  handling: Handling,
  hold: { readonly barTarget: string } | { readonly bracedAt: string },
): Handling {
  return {
    ...handling,
    act: "barTarget" in hold ? "barred" : "braced",
    thing: "barTarget" in hold ? thing(act, hold.barTarget) : `the way ${hold.bracedAt}`,
    tool: handling.thing ?? "something",
  };
}

function workDetail(
  act: VisitorAct,
  verb: Handling["act"],
  targetId?: string,
  toolId?: string,
  way?: string,
): Handling {
  return {
    act: verb,
    name: person(act, act),
    thing: targetId ? thing(act, targetId) : (way ?? "something"),
    ...(toolId && { tool: thing(act, toolId) }),
  };
}

export function work(
  act: VisitorAct,
  verb: Handling["act"],
  targetId?: string,
  toolId?: string,
  way?: string,
) {
  if (!act.perception) return {};
  const { seen, reduced } = visitorAudience(
    act.state,
    act.spaceId,
    act,
    act.perception.policy,
    targetId,
  );
  const target = targetId ? visitorItemById(act.policy, targetId) : undefined;
  const { withoutHearing } =
    verb === "struck" || verb === "used" ? bodyLimits(act.policy, act.state) : {};
  return {
    work: {
      ...(withoutHearing && { withoutHearing }),
      ...((!target || target.discoverBy || target.group) &&
        targetId && { concealedTarget: true as const }),
      spaceId: act.spaceId,
      seen,
      reduced,
      ...(targetId && { targetId }),
      ...(toolId && { toolId }),
      handling: workDetail(act, verb, targetId, toolId, way),
    },
  };
}

export type Work = NonNullable<ReturnType<typeof work>["work"]>;

/** Fill gaps in the existing effect perceptions without duplicating a witnessed act. */
export function witnessedWork(
  event: Pick<RecordedVisitorEvent, "eventId" | "commandId" | "type" | "payload">,
  other?: PerceiveRecorded,
): PerceiveRecorded | undefined {
  const { work } = event.payload as { work?: Work };
  if (!work) return other;
  const { seen, reduced, spaceId, handling, targetId } = work;
  const deaf = new Set(work.withoutHearing);
  return (state, policy, options) => {
    const prior = (other?.(state, policy, options) ?? []).filter(
      ({ draft }) => !deaf.has(draft.actorId),
    );
    const eyes = new Set(
      prior
        .filter(
          ({ draft }) =>
            draft.type === "PerceptionRecorded" &&
            (draft.payload.modality === "sight" ||
              (draft.payload.perceived as PerceivedEvent | undefined)?.handling) &&
            draft.payload.detailLevel !== "none",
        )
        .map(({ draft }) => draft.actorId),
    );
    const observers = [...seen, ...reduced].filter((id) => !eyes.has(id));
    const partial = new Set(reduced);
    const added = perceiveVisitorSpeech(
      state,
      {
        type: event.type,
        eventId: event.eventId,
        commandId: event.commandId,
        spaceId,
        handling,
        ...(targetId && { targetId }),
        observers: observers.map((observerId) => ({
          observerId,
          reducedSight: partial.has(observerId),
          modality: "sight",
          reasonCode: "space-contents",
        })),
      },
      policy,
      options,
    );
    const taken = new Set(added.map(({ draft }) => draft.actorId));
    return [...prior.filter(({ draft }) => !taken.has(draft.actorId)), ...added];
  };
}

/** Record appearances while both people are here. Hearing words alone identifies neither face. */
export function dialogue(act: VisitorAct, residentId?: string) {
  const { state, spaceId, perception } = act;
  const { seen } = visitorAudience(state, spaceId, act, perception?.policy);
  const visitor = person(act, act);
  if (!residentId) return { seen, visitor };
  const recognized = visitorAudience(state, spaceId, act, perception?.policy, residentId).seen;
  const label = thing(act, residentId);
  return {
    seen,
    visitor,
    residentId,
    resident: label === "something" ? "someone" : label,
    recognized,
  };
}
