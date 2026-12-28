import type { SpaceId } from "@clockgrove/contracts";
import {
  carriedAlong,
  type PersonEventData,
  type ResidentHoldFact,
  withContents,
} from "@clockgrove/domain";
import {
  actingHolder,
  decideLiftCarried,
  exchangesLeft,
  neededUntilNow,
  settleHarm,
  type VisitorTransition,
  visitorsOf,
} from "@clockgrove/kernel";
import type { ControlRecord } from "../world-command/record.js";
import type { WorldCommandAppend } from "../world-command/types.js";
import { heldBy, refused, settling, type VisitorAct } from "./act.js";
import { causedEvents, followed } from "./causing.js";
import { confirmFalls } from "./confirming.js";
import { VISITOR_COMMONS, VISITOR_TRANSITION } from "./events.js";
import { afterSupportChange, frameOf, installedMap, settlingGone } from "./mobility.js";

type Told = Parameters<typeof causedEvents>[2][number];

/**
 * What an act that told `lifecycle` and left `after` records. A lift can remove a support whether the
 * helper answered now or agreed in advance.
 */
export function settleRaised(
  act: VisitorAct,
  lifecycle: ReturnType<typeof causedEvents>,
  after: VisitorAct["state"],
) {
  const raised = lifecycle.findIndex(
    (event) =>
      event.type === "lift.raised" ||
      (event.type === "lift.set-down" &&
        after.structure?.some((p) => p.build && p.id === event.payload.objectId)),
  );
  const told = { lifecycle, notices: [], changed: after, remaining: act.locked.document.schedules };
  if (raised < 0) return { ok: true, record: told } as const;
  const result = afterSupportChange(act, after, act.current.possessions, act.eventAt(raised));
  if (!result.ok) return result;
  const { notices, state } = result;
  const gone = notices.length > 0 && settlingGone(act, state, lifecycle);
  return { ok: true, record: { ...told, ...gone, notices } } as const;
}

/** Commits what people did as the world's own events, and what residents perceived of them. */
export function recordTold(
  act: VisitorAct,
  events: readonly (PersonEventData | Told)[],
  record: ControlRecord = {},
  released?: Extract<ResidentHoldFact, { action: "release-holds" }>,
): WorldCommandAppend {
  let lifecycle = causedEvents(act, act.state, events);
  let after = followed(act.state, lifecycle);
  const criticalHealth = act.behavior.policy.wellbeing?.criticalHealth;
  if (act.policy.playerNeeds?.harmSteps?.deepWater && criticalHealth !== undefined) {
    const index = lifecycle.findIndex((e) => e.type === "lift.carried");
    if (index >= 0) {
      const water = settleHarm(
        after,
        act.policy,
        { kind: "deepWater", before: act.state },
        act.eventAt(index),
        criticalHealth,
      );
      if (!water.ok) return { ...refused(water), visitorDenial: "policy-denied" };
      after = water.state;
      if (water.changes.length)
        lifecycle = lifecycle.map((e, i) =>
          i === index ? { ...e, waterHarm: { changes: water.changes, criticalHealth } } : e,
        );
    }
  }
  const result = settleRaised(act, lifecycle, after);
  if (!result.ok) return refused(result);
  const warning = confirmFalls(act, result.record.notices);
  if (warning) return warning;
  const payload = released && {
    revision: act.state.revision.toString(),
    simulationTime: act.state.simulationTime.toString(),
    fact: released,
  };
  return act.perceiveEvents(
    act.append(released ? VISITOR_COMMONS : VISITOR_TRANSITION, payload ?? null, {
      ...result.record,
      ...record,
    }),
  );
}

/**
 * The move of a visitor who bears a thing with others: it takes all of them, as one act. It is
 * recorded as `lift.carried` alone, so nobody sees one of them walk and the rest follow.
 */
export function carryTogether(
  act: VisitorAct,
  moved: Extract<VisitorTransition, { kind: "moved" }>,
): WorldCommandAppend {
  const held = heldBy(act);
  if (!held.ok) return held.refusal;
  const { installed, state, current, senses, spaceId: to } = act;
  const { anchor: from } = held;
  const { roles } = act.request.authorityDecision.inputs;
  const person = actingHolder(act);
  const carried = decideLiftCarried(
    installedMap(installed),
    person.kind === "character" ? { state, possessions: visitorsOf(state).held() } : current,
    { person, spaceId: from, roles, senses },
    { spaceId: to, frameId: frameOf(installed, to), exit: moved.exit },
    act.locked.visitorRoles ?? {},
  );
  if (!carried.ok) return refused(carried);
  const [{ payload }] = carried.events;
  const personas = new Set(
    payload.bearers.flatMap((one) => (one.kind === "persona" ? [one.personaId] : [])),
  );
  const moving = withContents(state.entities, carriedAlong(payload));
  const events = [
    // What the old room did to them is settled before they leave it.
    ...neededUntilNow(state, act.behavior.policy, moving),
    ...exchangesLeft(state, payload.bearers, moving, "They have a load to carry."),
    ...carried.events,
  ];
  const settlement = settling(act);
  const after = followed(state, causedEvents(act, state, events));
  return recordTold(act, events, {
    settlement: {
      ...settlement,
      // They all hear from where they arrive.
      listeners: settlement.listeners.map((listener) =>
        listener.spaceId === from && personas.has(listener.personaId)
          ? { ...listener, spaceId: to as SpaceId }
          : listener,
      ),
      action: { kind: "move", transition: moved, after },
    },
  });
}
