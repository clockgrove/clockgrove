import { replayWorldEvents, type WorldEvent, type WorldState } from "@clockgrove/domain";
import { createDeterministicIdSource, type WorldSemanticEvent } from "@clockgrove/kernel";
import { WORLD_COMMAND_ID_STREAM } from "../world-command/types.js";
import type { VisitorAct } from "./act.js";

type Told<Event> = Event extends WorldEvent ? Pick<Event, "type" | "payload"> : never;

/** The state after events an act caused. */
export const followed = (state: WorldState, events: readonly WorldSemanticEvent[]) =>
  replayWorldEvents(state, events as readonly WorldEvent[]);

/**
 * The world's own events that a visitor's act caused, such as a death or a meal: each in `state`'s
 * world and at its time, attributed to the visitor, and numbered on from its revision.
 */
export function causedEvents(
  { commandId, attribution, behavior }: Pick<VisitorAct, "commandId" | "attribution" | "behavior">,
  state: WorldState,
  events: readonly Told<WorldEvent>[],
): readonly WorldSemanticEvent[] {
  const { tenantId, worldId, timelineId, partitionId, simulationTime } = state;
  return events.map((event, offset) => {
    const eventIndex = Number(state.revision) + offset;
    if (!Number.isSafeInteger(eventIndex)) throw new RangeError("Event index exhausted");
    return {
      schemaVersion: 1,
      tenantId,
      worldId,
      timelineId,
      partitionId,
      simulationTime,
      attribution,
      commandId,
      eventIndex,
      eventId: createDeterministicIdSource({
        commandId,
        eventIndex,
        randomStream: WORLD_COMMAND_ID_STREAM,
      }).next("EventId"),
      policyVersions: { routine: behavior.policy.version },
      ...event,
    } as WorldSemanticEvent;
  });
}
