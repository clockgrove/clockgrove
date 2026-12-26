import type { ObjectId } from "@clockgrove/contracts";
import type {
  ContainmentPayload,
  MovementCommandType,
  WorldEntity,
  WorldEvent,
} from "@clockgrove/domain";

/** What the carriers of orders do as time passes. */
const ORDER_STEP_TYPES: readonly string[] = Object.freeze([
  "order.moved",
  "order.told",
  "order.tried",
  "order.held",
  "order.stopped",
  "order.arrived",
  "order.reported",
  // To fetch a thing is work.
  "person.worked",
]);
/**
 * The events of the world time a movement or portal command passes (see `runWorld`): the events
 * `world.advance` emits for its time, other than `time.advanced`.
 */
export const WORLD_TIME_TYPES: readonly string[] = Object.freeze([
  "exchange.ended",
  "social.promise-kept",
  "social.promise-expired",
  "claim.lapsed",
  ...ORDER_STEP_TYPES,
  "pursuit.found",
  "pursuit.tracked",
  "pursuit.lost",
  "character.left",
  "character.arrived",
  "environment.phase-changed",
  "elements.changed",
  "weather.transitioned",
  "exposure.threshold-crossed",
  "resource.spoiled",
  "resource.appeared",
  "resource.weather-integrated",
  "surface.band-crossed",
  "surface.carried-drained",
  "process.command-attempted",
  "resource.transferred",
  "amount.settled",
  "growth.integrated",
  "growth.stage-changed",
  "needs.changed",
  "wellbeing.integrated",
  "needs.threshold-crossed",
  "comfort.changed",
  "health.threshold-crossed",
  "lifecycle.died",
  "lifecycle.successor-intended",
  "lifecycle.stage-changed",
  "lifecycle.gestation-milestone",
  "lifecycle.born",
  "lifecycle.conceived",
  "routine.selected",
  "location.changed",
  "resource.consumed",
  "needs.relieved",
  "belief.acted",
  "movement.started",
  "movement.replanned",
  "movement.interrupted",
  "movement.completed",
  "movement.region-entered",
  "movement.region-exited",
  "movement.region-remained",
  "movement.portal-crossed",
]);
// Enforced by the resource event-authority invariant. Weather has no process-event exception.
export const WORLD_COMMAND_AUTHORITY_EVENTS: readonly string[] = Object.freeze([
  "exchange.ended",
  "social.promise-kept",
  "social.promise-expired",
  "claim.lapsed",
  ...ORDER_STEP_TYPES,
  "pursuit.found",
  "pursuit.tracked",
  "pursuit.lost",
  "character.left",
  "character.arrived",
  "weather.changed",
  "needs.changed",
  "routine.selected",
  "time.advanced",
  "environment.phase-changed",
  "elements.changed",
  "weather.transitioned",
  "exposure.threshold-crossed",
  "resource.weather-integrated",
  "surface.band-crossed",
  "surface.carried-drained",
  "resource.spoiled",
  "growth.stage-changed",
  "growth.integrated",
  "wellbeing.integrated",
  "needs.threshold-crossed",
  "comfort.changed",
  "health.threshold-crossed",
  "movement.started",
  "movement.region-entered",
  "movement.region-exited",
  "movement.region-remained",
  "movement.portal-crossed",
  "movement.interrupted",
  "movement.replanned",
  "movement.completed",
  "resource.consumed",
  "location.changed",
  "needs.relieved",
  "belief.acted",
  "lifecycle.conceived",
  "lifecycle.gestation-milestone",
  "lifecycle.born",
  "lifecycle.stage-changed",
  "lifecycle.died",
  "lifecycle.successor-intended",
]);
/** The crossings a moving command's handler emits for its mover. */
const CROSSING_TYPES: readonly string[] = Object.freeze([
  "movement.region-entered",
  "movement.region-exited",
  "movement.region-remained",
  "movement.portal-crossed",
]);
/** The events of the mover's own movement that each moving command owns. */
export const OWN_MOVEMENT_TYPES: Readonly<
  Record<MovementCommandType | "portal.use", readonly string[]>
> = Object.freeze({
  "movement.start": ["movement.started", "movement.completed"],
  "movement.interrupt": ["movement.interrupted"],
  "movement.replan": ["movement.replanned", "movement.completed"],
  "portal.use": ["movement.started", "movement.completed"],
});
/**
 * The entity fields each event a moving command journals may change on the object its `objectId`
 * names (`movement.scope@5`). An event type not listed changes no entity field: its state, if any,
 * lives in the world's wellbeing, lifecycle, ecology or environment records. `lifecycle.born` adds
 * the entity its `childId` names instead.
 */
export const MOVING_ENTITY_FIELDS: Readonly<Record<string, readonly (keyof WorldEntity)[]>> =
  Object.freeze({
    "needs.changed": ["needs"],
    "needs.relieved": ["needs"],
    "resource.spoiled": ["resource"],
    "claim.lapsed": ["resource", "ownership"],
    "resource.appeared": ["resource"],
    "resource.weather-integrated": ["resource"],
    "growth.stage-changed": ["resource"],
    "resource.consumed": ["resource"],
    "amount.settled": ["resource"],
    "routine.selected": ["selectedAction"],
    "belief.acted": ["containment", "pose", "locationId"],
    "location.changed": ["locationId"],
    "lifecycle.died": ["lifecycle", "resource"],
    "movement.started": ["movement"],
    "movement.region-entered": ["movement"],
    "movement.region-exited": ["movement"],
    "movement.portal-crossed": ["movement"],
    "movement.replanned": ["movement", "pose"],
    "movement.interrupted": ["movement", "pose"],
    "movement.completed": ["movement", "pose"],
  });
/**
 * Two actors may consume together, and two declared processes may transfer or settle identical payloads.
 * Process transfer identity and adjacency are checked by `process.journaled-commands@1`.
 */
export const REPEATABLE_MOVING_TYPES: ReadonlySet<string> = new Set([
  "resource.consumed",
  "resource.transferred",
  "amount.settled",
]);
/** The holder one of those events takes units from, when it takes any. */
export function spentBy(event: WorldEvent): ObjectId | undefined {
  switch (event.type) {
    case "resource.transferred":
      return event.payload.fromObjectId;
    case "resource.consumed":
    case "amount.settled":
      return event.payload.objectId;
    default:
      return undefined;
  }
}
/** The movement events that begin, change or end one mover's movement (not its crossings). */
export const MOVEMENT_LIFECYCLE_TYPES: ReadonlySet<string> = new Set([
  "movement.started",
  "movement.replanned",
  "movement.interrupted",
  "movement.completed",
]);
/** The events a movement or portal command's own handler may emit. */
export function handlerTypes(command: string): readonly string[] {
  if (command === "portal.open") return ["portal.opened"];
  if (command === "portal.close") return ["portal.closed"];
  return [
    ...(OWN_MOVEMENT_TYPES[command as keyof typeof OWN_MOVEMENT_TYPES] ?? []),
    ...CROSSING_TYPES,
  ];
}

export function withoutVersion(payload: ContainmentPayload): unknown {
  const { schemaVersion: _version, ...rest } = payload;
  return rest;
}
