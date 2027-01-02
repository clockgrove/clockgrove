import type { GameCondition, PersonEventData } from "@clockgrove/domain";
import {
  burningSpaces,
  type GameWorld,
  heardStandingSounds,
  livingLook,
  lookAsVisitor,
  placeAfter,
  playerMap,
  sensesOf,
  visitorBodySenses,
  visitorHandle,
  visitorItemById,
  visitorsOf,
} from "@clockgrove/kernel";
import { decodeCanonicalNode } from "../canonical-node.js";
import type { JournalEventDraft } from "../journal.js";
import { plainValue } from "../partition-state.js";
import type { VisitorAct } from "../visitor/act.js";
import { visitorOf } from "../visitor/bodies.js";
import { VISITOR_TRANSITION } from "../visitor/events.js";
import { isRecord } from "../visitor/reading.js";
import { decodeVisitorTransition } from "../visitor/transitions.js";
import type { WorldCommandAppend } from "./types.js";

function asksForSense({ when }: { when: GameCondition }): boolean {
  function asks(condition: GameCondition): boolean {
    if (condition.is === "not") return asks(condition.of);
    if (condition.is === "all" || condition.is === "any") return condition.of.some(asks);
    return condition.is === "sensed";
  }
  return asks(when);
}

function arrivals(actor: VisitorAct, event: JournalEventDraft) {
  if (event.type === VISITOR_TRANSITION) {
    const spaceId = placeAfter(decodeVisitorTransition(event));
    return spaceId ? [{ by: visitorOf(event.attribution), spaceId }] : [];
  }
  // A joint crossing has a single kernel event and no individual transitions.
  if (event.type !== "lift.carried" || !isRecord(event.payload) || !event.payload.kernelEvent)
    return [];
  const {
    payload: { bearers, spaceId },
  } = plainValue(decodeCanonicalNode(event.payload.kernelEvent as never)) as Extract<
    PersonEventData,
    { type: "lift.carried" }
  >;
  return bearers.flatMap((bearer) => {
    if (bearer.kind !== "persona") return [];
    const body = (actor.locked.players ?? actor.locked.visitorListeners)?.find(
      (player) => player.personaId === bearer.personaId,
    );
    return body ? [{ by: visitorOf(body), spaceId }] : [];
  });
}

/** Resolve the same personal view and audible routes as an arrival, before later acts can change them. */
export function perceivedSubjects(actor: VisitorAct, result: WorldCommandAppend) {
  const evidence: NonNullable<GameWorld["evidence"]>[number][] = [];
  const { policy: base } = actor;
  const arrived = result.events.flatMap((event) => arrivals(actor, event));
  if (
    !arrived.length ||
    !base.games?.some(
      (game) => game.score?.points.some(asksForSense) || game.endings.some(asksForSense),
    )
  )
    return evidence;
  for (const { spaceId, by } of arrived) {
    // A live move can bring a light or the source itself into the room.
    const state =
      result.after?.state ??
      actor.locked.live?.glance({
        spaces: [spaceId],
        personas: [by.personaId],
        flames: true,
        localInteraction: true,
        fastenings: base.fastenings,
        referenced:
          base.standingSounds?.flatMap((sound) => (sound.entityId ? [sound.entityId] : [])) ?? [],
      }) ??
      actor.state;
    const policy = playerMap(base, state, by);
    const visitors = actor.locked.live?.visitors ?? visitorsOf(state);
    const observer = { ...by, senses: sensesOf(visitors, by) };
    const possessions = visitors.held();
    const view = lookAsVisitor(policy, spaceId, state, possessions, observer);
    if (!view.ok) continue;
    const scene = livingLook({
      state,
      view,
      sight: { policy, observer, possessions, anchor: spaceId },
    });
    for (const [thing, shown] of scene.shown) {
      const item = visitorItemById(policy, thing);
      if (item && visitorHandle(policy, item) === shown.id)
        evidence.push({ ...by, is: "sensed", thing });
    }
    if (policy.standingSounds?.length && visitorBodySenses(policy).includes("hearing"))
      heardStandingSounds(
        policy,
        spaceId,
        new Set(burningSpaces(state, observer.senses, policy)),
        state,
        (sound) => evidence.push({ ...by, is: "sensed", sound }),
      );
  }
  return evidence;
}
