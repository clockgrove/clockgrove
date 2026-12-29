import { personOf } from "@clockgrove/domain";
import {
  burningSpaces,
  type GameWorld,
  heardStandingSounds,
  livingLook,
  lookAsVisitor,
  sensesOf,
  visitorBodySenses,
  visitorHandle,
  visitorItemById,
  visitorsOf,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../visitor/act.js";
import { visitorOf } from "../visitor/bodies.js";
import { VISITOR_TRANSITION } from "../visitor/events.js";
import { VISITOR_EXAMINED } from "../visitor/families.list.js";
import { isRecord } from "../visitor/reading.js";
import { decodeVisitorTransition } from "../visitor/transitions.js";
import type { WorldCommandAppend } from "./types.js";

/** Resolve the same personal view and audible routes as an arrival, before later acts can change them. */
export function perceivedSubjects(actor: VisitorAct, result: WorldCommandAppend) {
  const evidence: NonNullable<GameWorld["evidence"]>[number][] = [];
  const { policy } = actor;
  for (const event of result.events) {
    if (
      event.type === VISITOR_EXAMINED &&
      isRecord(event.payload) &&
      typeof event.payload.objectId === "string"
    )
      evidence.push({ ...personOf(actor), is: "sensed", thing: event.payload.objectId });
    if (event.type !== VISITOR_TRANSITION) continue;
    const transition = decodeVisitorTransition(event);
    if (
      transition.kind === "left" ||
      (transition.kind === "moved" && transition.crossing === "departs")
    )
      continue;
    const { spaceId } = transition;
    const by = visitorOf(event.attribution);
    const state = result.after?.state ?? actor.state;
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
