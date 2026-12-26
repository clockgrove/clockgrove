// package-export: *

import {
  type Elsewhere,
  NOTHING_ELSEWHERE,
  reducePlaceEvent,
  WORLD_EVENT_DEFINITIONS,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { REGISTERED, type RegistrationResult } from "../execute/refusal.js";
import { EventRegistry, ReducerRegistry } from "./registry.js";

export const WORLD_OWNER = "clockgrove.world";
export const PORTAL_OWNER = "clockgrove.portal";

let reductions:
  | Map<WorldState, { readonly event: WorldEvent; readonly next: WorldState }>
  | undefined;
/** What the world holds outside the place the act runs on; nothing on a whole state. */
let elsewhere: Elsewhere = NOTHING_ELSEWHERE;

/**
 * Runs one act with the states its events led to kept, so a check that goes through the events
 * again reads each state instead of reducing the event a second time.
 */
export function withReductions<T>(run: () => T): T {
  const outer = { reductions, elsewhere };
  reductions = new Map();
  try {
    return run();
  } finally {
    ({ reductions, elsewhere } = outer);
  }
}

/** Says what the world holds outside the place this act runs on, for its births to count. */
export function reduceBeside(outside: Elsewhere): void {
  elsewhere = outside;
}

/** `reduceWorldEvent`, once per state and event object within one act. */
export function reduceOnce(state: WorldState, event: WorldEvent): WorldState {
  const known = reductions?.get(state);
  if (known?.event === event) return known.next;
  const next = reducePlaceEvent(state, event, elsewhere);
  reductions?.set(state, { event, next });
  return next;
}

/**
 * Registers every world event and exactly one reducer per type/version. Each reducer applies the
 * domain's reduceWorldEvent to its own event type only, so behavior is equivalent to the
 * unversioned reducer for the four registered events.
 */
export function registerWorldReducers(
  events: EventRegistry,
  reducers: ReducerRegistry<WorldState, WorldEvent>,
): RegistrationResult {
  for (const { type, version } of WORLD_EVENT_DEFINITIONS) {
    const registeredEvent = events.register({
      type,
      version,
      owner: type.startsWith("resource.")
        ? "clockgrove.resource"
        : type.startsWith("movement.")
          ? "clockgrove.movement"
          : type.startsWith("portal.")
            ? PORTAL_OWNER
            : /^(?:object|containment)\./u.test(type)
              ? "clockgrove.containment"
              : WORLD_OWNER,
    });
    if (!registeredEvent.ok) return registeredEvent;
    const registeredReducer = reducers.register({
      type,
      version,
      reduce: (state, event) => {
        if (event.type !== type || event.schemaVersion !== version)
          throw new TypeError("reducer received a different event type or version");
        return reduceOnce(state, event);
      },
    });
    if (!registeredReducer.ok) return registeredReducer;
  }
  return REGISTERED;
}
