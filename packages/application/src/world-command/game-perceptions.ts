import type { GameCondition } from "@clockgrove/domain";
import {
  burningSpaces,
  type GameWorld,
  heardStandingSounds,
  livingLook,
  lookAsVisitor,
  placeAfter,
  sensesOf,
  visitorBodySenses,
  visitorHandle,
  visitorItemById,
  visitorsOf,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../visitor/act.js";
import { visitorOf } from "../visitor/bodies.js";
import { VISITOR_TRANSITION } from "../visitor/events.js";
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

/** Resolve the same personal view and audible routes as an arrival, before later acts can change them. */
export function perceivedSubjects(actor: VisitorAct, result: WorldCommandAppend) {
  const evidence: NonNullable<GameWorld["evidence"]>[number][] = [];
  const { policy } = actor;
  for (const event of result.events) {
    if (event.type !== VISITOR_TRANSITION) continue;
    if (
      !policy.games?.some(
        (game) => game.score?.points.some(asksForSense) || game.endings.some(asksForSense),
      )
    )
      break;
    const spaceId = placeAfter(decodeVisitorTransition(event));
    if (!spaceId) continue;
    const by = visitorOf(event.attribution);
    // A live move can bring a light or the source itself into the room.
    const state =
      result.after?.state ??
      actor.locked.live?.glance({
        spaces: [spaceId],
        personas: [by.personaId],
        flames: true,
        localInteraction: true,
        fastenings: policy.fastenings,
        referenced:
          policy.standingSounds?.flatMap((sound) => (sound.entityId ? [sound.entityId] : [])) ?? [],
      }) ??
      actor.state;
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
