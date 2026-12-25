import type { SpaceId } from "@clockgrove/contracts";
import {
  carriedAlong,
  type PersonEventData,
  personaHolder,
  withContents,
} from "@clockgrove/domain";
import {
  commonsVisitorMap,
  decideLiftCarried,
  decideVisitorAction,
  exchangesLeft,
  neededUntilNow,
  type VisitorTransition,
} from "@clockgrove/kernel";
import type { ControlRecord } from "../world-command/record.js";
import type { WorldCommandAppend } from "../world-command/types.js";
import { heldBy, refused, settling, type VisitorAct } from "./act.js";
import { causedEvents, followed } from "./causing.js";
import { VISITOR_TRANSITION } from "./events.js";
import { frameOf, installedMap } from "./mobility.js";

type Told = Parameters<typeof causedEvents>[2][number];

/** Commits what people did as the world's own events, and what residents perceived of them. */
export function recordTold(
  act: VisitorAct,
  events: readonly (PersonEventData | Told)[],
  record: ControlRecord = {},
): WorldCommandAppend {
  const lifecycle = causedEvents(act, act.state, events);
  const changed = followed(act.state, lifecycle);
  return act.perceiveEvents(
    changed,
    act.append(VISITOR_TRANSITION, null, {
      lifecycle,
      changed,
      remaining: act.locked.document.schedules,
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
  const { installed, policy, state, current, senses, personaId, spaceId: to } = act;
  const { anchor: from } = held;
  const { roles } = act.request.authorityDecision.inputs;
  const mapFor = (persona: string) =>
    commonsVisitorMap(policy, state.commons, persona, state.simulationTime, from);
  const carried = decideLiftCarried(
    { ...installedMap(installed), spaces: mapFor(personaId).spaces },
    current,
    { person: personaHolder(personaId), spaceId: from, roles, senses },
    { spaceId: to, frameId: frameOf(installed, to), exit: moved.exit },
  );
  if (!carried.ok) return refused(carried);
  const [{ payload }] = carried.events;
  const personas = new Set(
    payload.bearers.flatMap((one) => (one.kind === "persona" ? [one.personaId] : [])),
  );
  // Nobody is taken where they could not go themselves.
  for (const persona of personas) {
    if (persona === personaId) continue;
    const way = { kind: "move", exit: moved.exit } as const;
    if (!decideVisitorAction(mapFor(persona), from, way).ok)
      return refused({
        code: "entry-denied",
        reason: "Whoever lifts with you may not go that way.",
      });
  }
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
