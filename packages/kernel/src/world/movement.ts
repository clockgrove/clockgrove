import {
  MOVEMENT_COMMAND_TYPES,
  type MovementCommandType,
  type MovementInterruptPayload,
  PORTAL_COMMAND_TYPES,
  type PortalCommandType,
  type PortalTogglePayload,
  parsePortalPayload,
  pendingPortalSteps,
  portalIsOpen,
  taskBodies,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { invalid, RefusalSignal, type RegistrationResult } from "../execute/refusal.js";
import type { HandlerOutput } from "../execute/registry.js";
import { PORTAL_OWNER } from "../reducers/world.js";
import { doorScope, movingScope } from "../scopes.js";
import { guardDomain, parseMovementPayloadAtBoundary } from "../spatial/boundary.js";
import {
  type MovementRuntime,
  movementPreconditionPath,
  runMovementHandler,
} from "../spatial/movement.js";
import {
  PORTAL_CHECKS,
  type PortalCheck,
  portalPreconditionPath,
  runPortalUse,
} from "../spatial/portal.js";
import {
  PASSED_TIME_CHECK,
  PASSED_TIME_VERSION,
  type WorldCheckRegistry,
  type WorldInvariantSubject,
  type WorldPrecondition,
} from "./checks.js";
import {
  handlerTypes,
  MOVEMENT_LIFECYCLE_TYPES,
  MOVING_ENTITY_FIELDS,
  OWN_MOVEMENT_TYPES,
  pouredBy,
  REPEATABLE_MOVING_TYPES,
  WORLD_TIME_TYPES,
} from "./events.js";
import { executing } from "./executing.js";
import type { WorldCommandRegistry, WorldContext, WorldHandlerExtra } from "./input.js";
import { MAX_EVENTS_PER_CALL, MAX_INPUTS_PER_CALL } from "./limits.js";
import { isProcessCommandEvent } from "./processes.js";
import { runWorld } from "./running.js";
import { children, entitiesById, entityPath, removedEntityDisagreement } from "./things.js";
import { isWorkEvent } from "./work.js";

/** A movement or portal command, run by `runWorld` so it passes the world time like `world.advance`. */
function runMovingCommand(
  context: WorldContext,
  move: (rt: MovementRuntime) => void,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  return runWorld(context, {
    type: context.command.type as MovementCommandType | PortalCommandType,
    // A moving command is atomic and never continued: over the budget it is refused whole.
    payload: {
      schemaVersion: 1,
      targetTime: context.state.simulationTime,
      maxInputs: MAX_INPUTS_PER_CALL,
      maxEvents: MAX_EVENTS_PER_CALL,
    },
    inputIdentity: () => "",
    move,
  });
}

/** `portal.open` and `portal.close` emit their one event; `portal.use` moves through the portal. */
export function runPortalCommand(
  context: WorldContext,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  return runMovingCommand(context, (rt) => {
    if (context.command.type === "portal.use") runPortalUse(rt);
    else
      rt.emit(
        context.command.type === "portal.open" ? "portal.opened" : "portal.closed",
        { portalId: (context.payload as PortalTogglePayload).portalId },
        context.state.simulationTime,
      );
  });
}

export function runMovementCommand(
  context: WorldContext,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  return runMovingCommand(context, runMovementHandler);
}

/** Index of the first emitted crossing that repeats a state or goes back in time, or -1. */
function badCrossingIndex(movement: NonNullable<WorldEntity["movement"]>): number {
  const inside = new Set(movement.initialInside);
  for (const [index, crossing] of movement.emitted.entries()) {
    if (index > 0 && crossing.time < movement.emitted[index - 1]!.time) return index;
    if (crossing.kind === "portal") continue;
    if (crossing.kind === "entered") {
      if (inside.has(crossing.regionId)) return index;
      inside.add(crossing.regionId);
    } else {
      if (!inside.has(crossing.regionId)) return index;
      inside.delete(crossing.regionId);
    }
  }
  return -1;
}

/**
 * The path of the first resource event of a moving command's world time that its ecology does not
 * own, or undefined: food spoils only when its holder's shelf life ends.
 */
function passedTimeDisagreement(
  initial: WorldState,
  events: readonly WorldEvent[],
  emptiedByPour: Set<string>,
): string | undefined {
  const ecology = executing.policy?.ecology;
  const arrived = new Map(
    (initial.ecology?.perishables ?? []).map((entry) => [
      entry.objectId as string,
      entry.arrivedAt,
    ]),
  );
  const quantities = new Map(
    initial.entities.map((entity) => [entity.objectId as string, entity.resource?.quantity ?? 0]),
  );
  for (const [index, event] of events.entries()) {
    const time = event.simulationTime;
    const objectId = (event.payload as { objectId?: string }).objectId as string;
    let owned = true;
    for (const { fromObjectId: from, toObjectId: to, quantity } of pouredBy(event)) {
      if (arrived.has(to)) arrived.set(to, arrived.get(from) ?? time);
      quantities.set(from, (quantities.get(from) ?? 0) - quantity);
      quantities.set(to, (quantities.get(to) ?? 0) + quantity);
      if (quantities.get(from) === 0) {
        emptiedByPour.add(from);
        if (arrived.has(from)) arrived.set(from, null);
      }
    }
    if (event.type === "resource.appeared") {
      owned = false;
    } else if (event.type === "resource.spoiled") {
      const holder = ecology?.perishables.find((candidate) => candidate.objectId === objectId);
      const since = arrived.get(objectId);
      owned = holder !== undefined && since != null && since + holder.shelfLifeMs === time;
      arrived.set(objectId, null);
      quantities.set(objectId, 0);
    } else if (event.type === "resource.consumed") {
      quantities.set(objectId, (quantities.get(objectId) ?? 0) - event.payload.quantity);
      if (quantities.get(objectId) === 0 && arrived.has(objectId)) arrived.set(objectId, null);
    } else if (event.type === "amount.settled") {
      const { change, quantity } = event.payload;
      const before = quantities.get(objectId) ?? 0;
      const after = before + (change === "make" ? quantity : -quantity);
      quantities.set(objectId, after);
      if (arrived.has(objectId) && (before === 0 || after === 0))
        arrived.set(objectId, after === 0 ? null : time);
    } else if (event.type === "growth.stage-changed" && event.payload.spoiled !== undefined) {
      quantities.set(objectId, 0);
    } else if (event.type === "growth.stage-changed" && event.payload.yield !== undefined) {
      quantities.set(objectId, (quantities.get(objectId) ?? 0) + event.payload.yield.quantity);
    }
    if (!owned) return `events[${index}].simulationTime`;
  }
  return undefined;
}

/**
 * The path of the first event a moving command (`movement.*`, `portal.use`) may not emit, or
 * undefined. The mover's own movement events belong to the command alone; the world time's events,
 * including other objects' movement events, come from the systems that run with it. A mover's
 * `movement.interrupted` is also allowed when its `lifecycle.died` follows at the same time.
 */
function movingEventAuthority(
  type: MovementCommandType | "portal.use",
  subject: WorldInvariantSubject,
): string | undefined {
  const mover = (subject.payload as { readonly objectId?: string }).objectId;
  const { events } = subject;
  const index = events.findIndex((event, at) => {
    if (isWorkEvent(events, at)) return false;
    if (!WORLD_TIME_TYPES.includes(event.type)) return true;
    if (
      (event.type === "resource.transferred" ||
        event.type === "amount.settled" ||
        event.type === "process.command-attempted") &&
      !isProcessCommandEvent(events, at)
    )
      return true;
    if (!MOVEMENT_LIFECYCLE_TYPES.has(event.type)) return false;
    if ((event.payload as { readonly objectId?: string }).objectId !== mover) return false;
    if (OWN_MOVEMENT_TYPES[type].includes(event.type)) return false;
    return !(
      event.type === "movement.interrupted" &&
      events
        .slice(at + 1)
        .some(
          (later) =>
            later.type === "lifecycle.died" &&
            later.simulationTime === event.simulationTime &&
            (later.payload as { readonly objectId?: string }).objectId === mover,
        )
    );
  });
  return index < 0 ? undefined : `events[${index}].type`;
}

export function registerMovementChecks(
  preconditions: WorldCheckRegistry<WorldPrecondition>,
  invariants: WorldCheckRegistry<WorldInvariantSubject>,
): RegistrationResult {
  /** `portal.use` moves its actor like `movement.start`, so it shares the movement invariants. */
  const moving = [...MOVEMENT_COMMAND_TYPES, "portal.use"] as const;
  const pre = (name: "active-object" | "route" | "timing") =>
    preconditions.register({
      name: `movement.${name}`,
      version: 1,
      commands: MOVEMENT_COMMAND_TYPES,
      check: ({ state, command, payload }) =>
        movementPreconditionPath(name, state, command.type, command.commandId, payload),
    });
  const results = [
    ...MOVEMENT_COMMAND_TYPES.map((type) =>
      invariants.register({
        name: `movement.event-authority.${type}`,
        version: 3,
        commands: [type],
        check: (subject) => movingEventAuthority(type, subject),
      }),
    ),
    pre("active-object"),
    pre("route"),
    pre("timing"),
    preconditions.register({
      name: PASSED_TIME_CHECK,
      version: PASSED_TIME_VERSION,
      commands: ["movement.interrupt", "movement.replan"],
      check: ({ state, input, payload }) =>
        (payload as MovementInterruptPayload).at - state.simulationTime >
        input.pack.pack.policy.decisionIntervalMs
          ? "payload.at"
          : undefined,
    }),
    invariants.register({
      name: "movement.events-ordered-and-unique",
      version: 3,
      commands: moving,
      check: ({ initial, state, events }) => {
        // Every event is in time order and none repeats, except a consumption: two actors eating
        // from one holder at one time journaled the same `resource.consumed` before it named its
        // eater (`consumerId`), and replay still reads those journals.
        let last = initial.simulationTime;
        const seen = new Set<string>();
        for (const [index, event] of events.entries()) {
          if (event.simulationTime < last) return `events[${index}].simulationTime`;
          last = event.simulationTime;
          if (REPEATABLE_MOVING_TYPES.has(event.type)) continue;
          const key = canonicalSerialize({
            type: event.type,
            time: event.simulationTime,
            payload: event.payload,
          });
          if (seen.has(key)) return `events[${index}]`;
          seen.add(key);
        }
        return events.length > 0 && state.simulationTime !== last
          ? "state.simulationTime"
          : undefined;
      },
    }),
    invariants.register({
      name: "movement.crossings-consistent",
      version: 1,
      readsPolicy: false,
      check: ({ state }) => {
        for (const entity of state.entities) {
          if (entity.movement === undefined) continue;
          const bad = badCrossingIndex(entity.movement);
          if (bad >= 0) return `${entityPath(state, entity)}.movement.emitted[${bad}]`;
        }
        return undefined;
      },
    }),
    invariants.register({
      name: "movement.scope",
      version: 5,
      commands: moving,
      check: ({ initial, state, events, payload }) => {
        // The command moves one object: its own events name its mover, and the only other objects
        // with movement events are needs actors, the ones the routine movers move, and objects whose
        // dwell falls due (`movement.region-remained` changes no entity field). The world time it
        // passes changes, on each object an event names, only the fields that event type owns
        // (`MOVING_ENTITY_FIELDS`); the mover's movement and pose change only through movement
        // events. Food appears and spoils only at the times its ecology owns. The frames, regions
        // and anchor graphs never change, and the weather only at a weather transition. An entity
        // leaves only as a dead actor moved to the lifecycle lineage, or evicted from a full one
        // (#358). Structural damage also removes broken things and creates pieces.
        const emptiedByPour = new Set<string>();
        const unowned = passedTimeDisagreement(initial, events, emptiedByPour);
        if (unowned !== undefined) return unowned;
        const mover = (payload as { readonly objectId?: string }).objectId;
        const born = new Set(
          events
            .filter((event) => event.type === "lifecycle.born")
            .map((event) => (event.payload as { childId: string }).childId),
        );
        const objectOf = (event: WorldEvent) =>
          (event.payload as { readonly objectId?: string }).objectId;
        const moved = new Set(
          events
            .filter(
              (event) =>
                event.type.startsWith("movement.") && event.type !== "movement.region-remained",
            )
            .map(objectOf),
        );
        if (!moved.has(mover)) return "events";
        const initialById = entitiesById(initial.entities);
        for (const objectId of moved)
          if (
            objectId !== mover &&
            !born.has(objectId as string) &&
            initialById.get(objectId as string)?.needs === undefined
          )
            return "events";
        const weather = events.some((event) => event.type === "weather.transitioned");
        for (const key of ["weather", "spatialFrames", "spatialRegions", "anchorGraphs"] as const)
          if (
            !(key === "weather" && weather) &&
            canonicalSerialize(initial[key] ?? null) !== canonicalSerialize(state[key] ?? null)
          )
            return `state.${key}`;
        const broken = new Set<string>();
        const gone = new Set<string>();
        const choices = new Map<string, WorldEntity["selectedAction"]>();
        const released = new Map<string, Set<string>>();
        for (const event of events) {
          if (event.type === "routine.selected")
            choices.set(event.payload.objectId, event.payload.action);
          if (event.type === "structure.damaged" && event.payload.damage) {
            const { revised, removed, pieces } = event.payload.damage;
            for (const id of removed) {
              broken.add(id);
              gone.add(id);
            }
            for (const { objectId, spaceId } of revised)
              if (initialById.get(objectId)?.spaceId !== spaceId) gone.add(objectId);
            for (const piece of pieces) born.add(piece.objectId);
            for (const { objectId, ...fields } of revised)
              released.set(
                objectId,
                new Set([...(released.get(objectId) ?? []), ...Object.keys(fields)]),
              );
          }
          if (event.type === "elements.changed")
            for (const change of event.payload.changes)
              if (change.kind === "put-out" || change.kind === "burned")
                released.set(
                  change.objectId,
                  new Set([...(released.get(change.objectId) ?? []), "burning", "light"]),
                );
          // What a resident's work pours, by itself or within a trade it settled.
          for (const poured of pouredBy(event)) {
            for (const id of [poured.fromObjectId, poured.toObjectId]) {
              const set = released.get(id) ?? new Set<string>();
              set.add("resource");

              released.set(id, set);
            }
          }
          // A carrier goes with all they hold, and tires; a thing fetched is taken up, and later put down.
          if (event.type.startsWith("order.")) {
            const step = event.payload as { orderId: string; moved?: string[]; fetched?: string };
            const { orderId, moved } = step;
            const fetched =
              step.fetched ?? initial.orders?.find((order) => order.orderId === orderId)?.fetched;
            for (const id of [...(moved ?? []), ...(fetched === undefined ? [] : [fetched])])
              released.set(
                id,
                new Set([
                  ...(released.get(id) ?? []),
                  ...["spaceId", "pose", "locationId", "movement", "settledDwells"],
                  ...["selectedAction", "tiredUntil", ...(id === fetched ? ["containment"] : [])],
                ]),
              );
          }
          if (event.type === "plot.watered")
            released.set(
              event.payload.fromObjectId,
              (released.get(event.payload.fromObjectId) ?? new Set<string>()).add("resource"),
            );
          if (event.type === "social.promise-kept" || event.type === "character.arrived")
            for (const id of withContents(
              initial.entities,
              event.type === "character.arrived"
                ? [event.payload.objectId, ...(event.payload.along ?? [])]
                : taskBodies(event.payload, initial.entities),
            ))
              released.set(
                id,
                new Set([
                  ...(released.get(id) ?? []),
                  ...["spaceId", "pose", "locationId", "movement", "settledDwells"],
                  "selectedAction",
                ]),
              );
          const objectId = objectOf(event);
          // What the dead held is put down where they lie (`releaseHeld`).
          if (event.type === "lifecycle.died")
            for (const held of children(initial, event.payload.objectId))
              released.set(
                held.objectId,
                new Set([
                  ...(released.get(held.objectId) ?? []),
                  ...MOVING_ENTITY_FIELDS["belief.acted"]!,
                ]),
              );
          const fields = MOVING_ENTITY_FIELDS[event.type];
          if (objectId === undefined || fields === undefined) continue;
          const set = released.get(objectId) ?? new Set<string>();
          for (const field of fields) set.add(field);
          released.set(objectId, set);
        }
        if (removedEntityDisagreement(initial, state, [...broken])) return "state.entities";
        for (const entity of state.entities) {
          const before = initialById.get(entity.objectId);
          if (before === undefined) {
            if (!born.has(entity.objectId)) return "state.entities";
            continue;
          }
          let free = released.get(entity.objectId);
          if (before.burning && !entity.burning && emptiedByPour.has(entity.objectId))
            free?.add("burning").add("light");
          // withoutThing reparents children. withoutChoicesOf also runs for cross-space falls.
          if (gone.size) {
            free ??= new Set<string>();
            const holder = before.containment?.containerId;
            if (holder && broken.has(holder)) free.add("containment");
            if (before.locationId && gone.has(before.locationId)) free.add("locationId");
            const chosen = [before.selectedAction, choices.get(entity.objectId)].some(
              (action) =>
                (action?.targetObjectId && gone.has(action.targetObjectId)) ||
                (action?.thingId && gone.has(action.thingId)),
            );
            if (chosen) {
              free.add("selectedAction");
              if (before.movement?.status === "active" || moved.has(entity.objectId)) {
                free.add("movement");
                free.add("pose");
              }
            }
          }
          const kept = (value: WorldEntity) =>
            canonicalSerialize(
              Object.fromEntries(Object.entries(value).filter(([key]) => free?.has(key) !== true)),
            );
          if (kept(before) !== kept(entity)) return entityPath(state, entity);
        }
        return undefined;
      },
    }),
  ];
  return results.find((result) => !result.ok) ?? { ok: true };
}

/**
 * Portal preconditions (`portal.<check>@1`, see `portalPreconditionPath`), per-command event
 * authority, and the global `portal.transit-open@1`: no active movement still has to cross a
 * portal that is not open, so actors cross only through open portals.
 */
export function registerPortalChecks(
  preconditions: WorldCheckRegistry<WorldPrecondition>,
  invariants: WorldCheckRegistry<WorldInvariantSubject>,
): RegistrationResult {
  const results = [
    ...PORTAL_CHECKS.map((name: PortalCheck) =>
      preconditions.register({
        name: `portal.${name}`,
        version: 1,
        commands: PORTAL_COMMAND_TYPES,
        check: ({ state, command, payload }) =>
          portalPreconditionPath(
            name,
            state,
            command.type as PortalCommandType,
            command.commandId,
            payload,
          ),
      }),
    ),
    ...PORTAL_COMMAND_TYPES.map((type) =>
      invariants.register({
        name: `portal.event-authority.${type}`,
        // `portal.use` allows the world time's events: those of `world.advance` since version 3.
        version: type === "portal.use" ? 3 : 1,
        commands: [type],
        check: (subject) => {
          if (type === "portal.use") return movingEventAuthority(type, subject);
          const allowed = handlerTypes(type);
          const index = subject.events.findIndex((event) => !allowed.includes(event.type));
          return index < 0 ? undefined : `events[${index}].type`;
        },
      }),
    ),
    invariants.register({
      name: "portal.transit-open",
      version: 1,
      readsPolicy: false,
      check: ({ state }) => {
        for (const entity of state.entities) {
          if (entity.movement === undefined) continue;
          const steps = pendingPortalSteps(entity.movement);
          const index = steps.findIndex((step) => !portalIsOpen(state, step.portalId));
          if (index >= 0) {
            const at = (entity.movement.portalSteps ?? []).length - steps.length + index;
            return `${entityPath(state, entity)}.movement.portalSteps[${at}]`;
          }
        }
        return undefined;
      },
    }),
  ];
  return results.find((result) => !result.ok) ?? { ok: true };
}

export function registerMovementCommands(commands: WorldCommandRegistry): RegistrationResult {
  for (const type of MOVEMENT_COMMAND_TYPES) {
    const registered = commands.register({
      type,
      version: 1,
      owner: "clockgrove.movement",
      expectedRevision: "required",
      scope: movingScope,
      validatePayload: (payload) => {
        try {
          canonicalSerialize(payload);
        } catch {
          invalid("payload");
        }
        const parsed = parseMovementPayloadAtBoundary(type, payload);
        if (!parsed.ok) throw new RefusalSignal(parsed.error);
      },
      handler: runMovementCommand,
    });
    if (!registered.ok) return registered;
  }
  for (const type of PORTAL_COMMAND_TYPES) {
    const registered = commands.register({
      type,
      version: 1,
      owner: PORTAL_OWNER,
      expectedRevision: "required",
      scope: doorScope,
      validatePayload: (payload) => {
        try {
          canonicalSerialize(payload);
        } catch {
          invalid("payload");
        }
        const parsed = guardDomain(() => parsePortalPayload(type, payload));
        if (!parsed.ok) throw new RefusalSignal(parsed.error);
      },
      handler: runPortalCommand,
    });
    if (!registered.ok) return registered;
  }
  return { ok: true };
}
