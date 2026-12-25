import {
  type AuthoredComponentChange,
  applyAuthoredComponent,
  applyAuthoredMove,
  applyAuthoredSpace,
  applyStructuralRelationship,
  authoredAsset,
  authoredComponent,
  authoredEntity,
  authoredPortal,
  authoredRelationship,
  authoredRemovalId,
  authoredSchedule,
  authoredSeedTransfer,
  authoredSuccessor,
  createWorldState,
  decodeAuthoredMove,
  decodeAuthoredRain,
  decodeAuthoredRule,
  decodeAuthoredSpace,
  type WorldState,
} from "@clockgrove/domain";
import type { RegistrationResult } from "../execute/refusal.js";
import { WORLD_OWNER } from "../reducers/world.js";
import {
  authoredScope,
  bindingScope,
  headerScope,
  regionScope,
  relationshipScope,
  seedScope,
  timedScope,
} from "../scopes.js";
import { runWorldCommand } from "./advancing.js";
import { runContainmentCommand } from "./containment.js";
import { worldContinuousAt } from "./continuous.js";
import type {
  WorldCommand,
  WorldCommandRegistry,
  WorldContext,
  WorldKernelInput,
} from "./input.js";
import { worldRegistryIdentity } from "./nested.js";
import { emitAuthoredChange, immediateCommandResult, physicalEmitter } from "./results.js";
import { emitOccupantLocation, settleOccupant, shelterOccupancyChanges } from "./shelter.js";
import { active, canRetire } from "./things.js";
import { transferAvailablePath, transferReferencePath } from "./transfers.js";

/** Preserve the old rain exposure to the command time, then project the newly effective cover. */
export function runComponentEdit(context: WorldContext, change: AuthoredComponentChange) {
  const { state, input } = context;
  const emit = physicalEmitter(context);
  if (change.type !== "clockgrove.shelter" && change.type !== "clockgrove.weather-exposure") {
    emit({ type: "component.authored", payload: change });
    return immediateCommandResult(context);
  }
  const after = { ...state, entities: applyAuthoredComponent(state, change) };
  const coat = change.type === "clockgrove.weather-exposure";
  const changes =
    change.type === "clockgrove.shelter"
      ? shelterOccupancyChanges(
          state,
          after,
          change.objectId,
          input.pack.pack.policy.utility !== undefined,
        )
      : [];
  const moved = new Set(changes.map((c) => c.occupant.objectId));
  const affected = state.entities.filter(
    (e) =>
      moved.has(e.objectId) ||
      (coat && e.objectId === change.objectId) ||
      (change.type === "clockgrove.shelter" && e.locationId === change.objectId),
  );
  if (affected.length) {
    const continuous = worldContinuousAt(
      state,
      input.pack.pack.policy,
      state.simulationTime,
      new Set(affected.map((entity) => entity.objectId)),
    );
    for (const occupant of affected) settleOccupant(state, continuous, emit, occupant);
  }
  const projectLocations = () => {
    for (const { occupant, locationId } of changes)
      emitOccupantLocation(context, emit, occupant.objectId, locationId);
  };
  if (change.action === "remove") projectLocations();
  emit({ type: "component.authored", payload: change });
  if (change.action !== "remove") projectLocations();
  return immediateCommandResult(context);
}

export function registerAuthoringCommands(commands: WorldCommandRegistry): RegistrationResult {
  for (const action of ["create", "update", "remove"] as const) {
    const registration = commands.register({
      type: `world.space.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: regionScope,
      validatePayload: (value, { state }) => {
        const change = decodeAuthoredSpace(action, value);
        createWorldState({ ...state, spatialRegions: applyAuthoredSpace(state, change) });
      },
      handler: (context) =>
        emitAuthoredChange(context, {
          type: "space.authored",
          payload: decodeAuthoredSpace(action, context.payload),
        }),
    });
    if (!registration.ok) return registration;
  }
  for (const action of ["create", "update", "remove"] as const) {
    const change = (state: WorldState, value: unknown, input: WorldKernelInput) => {
      if (!input.branchAuthoringDefinitions)
        throw new RangeError("installed portal declarations required");
      return authoredPortal(state, value, input.branchAuthoringDefinitions, action);
    };
    const portal = commands.register({
      type: `world.portal.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: authoredScope,
      validatePayload: (value, { state, input }) => {
        change(state, value, input);
      },
      handler: (context) =>
        emitAuthoredChange(context, change(context.state, context.payload, context.input)),
    });
    if (!portal.ok) return portal;
  }
  for (const action of ["create", "update", "remove"] as const) {
    const change = (input: WorldKernelInput, value: unknown) =>
      authoredSuccessor(action, value, input.branchAuthoringDefinitions?.successorPolicies ?? []);
    const registration = commands.register({
      type: `world.policy-reference.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: headerScope,
      validatePayload: (value, { state, input }) => {
        const lifecycle = input.pack.pack.policy.lifecycle;
        if (!state.lifecycle || !lifecycle) throw new RangeError("lifecycle required");
        const present =
          state.successorPolicy === undefined
            ? lifecycle.kinds.some((kind) => kind.successorRule !== null)
            : state.successorPolicy !== null;
        if ((action === "create") === present)
          throw new RangeError(
            present ? "successor reference already exists" : "successor reference is absent",
          );
        change(input, value);
      },
      handler: (context) => emitAuthoredChange(context, change(context.input, context.payload)),
    });
    if (!registration.ok) return registration;
  }
  for (const action of ["create", "update", "remove"] as const) {
    const change = (state: WorldState, value: unknown, input: WorldKernelInput) =>
      authoredComponent(
        action,
        state,
        value,
        input.branchAuthoringDefinitions?.componentTypes ?? [],
      );
    const registration = commands.register({
      type: `world.component.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: authoredScope,
      validatePayload: (value, { state, input }) => {
        const component = change(state, value, input);
        if (component.type === "clockgrove.resource") {
          const donor = input.pack.pack.policy.previewSeedStock;
          for (const kind of ["water", "food"] as const) {
            if (
              donor?.[kind] === component.objectId &&
              (component.action === "remove" ||
                (component.value as { kind?: unknown } | null)?.kind !== kind)
            )
              throw new RangeError("the declared seed donor requires its original resource kind");
          }
        }
        const entities = applyAuthoredComponent(state, component);
        // The existing cover calculation releases its occupants before this component disappears.
        const removing = component.type === "clockgrove.shelter" && action === "remove";
        createWorldState({
          ...state,
          entities: removing
            ? entities.map((entity) => {
                if (entity.locationId !== component.objectId) return entity;
                const { locationId: _previous, ...released } = entity;
                return released;
              })
            : entities,
        });
      },
      handler: (context) =>
        runComponentEdit(context, change(context.state, context.payload, context.input)),
    });
    if (!registration.ok) return registration;
  }
  for (const action of ["create", "update", "remove"] as const) {
    const change = (state: WorldState, value: unknown, input: WorldKernelInput) =>
      authoredRelationship(
        action,
        state,
        value,
        input.branchAuthoringDefinitions?.relationshipKinds ?? [],
        input.branchAuthoringDefinitions?.relationshipSpaceId,
      );
    const registration = commands.register({
      type: `world.relationship.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: relationshipScope,
      validatePayload: (value, { state, input }) => {
        applyStructuralRelationship(state, change(state, value, input));
      },
      handler: (context) =>
        emitAuthoredChange(context, {
          type: "relationship.authored",
          payload: change(context.state, context.payload, context.input),
        }),
    });
    if (!registration.ok) return registration;
  }
  const move = commands.register({
    type: "world.space.move",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    scope: authoredScope,
    validatePayload: (value, { state }) => {
      createWorldState({ ...state, entities: applyAuthoredMove(state, decodeAuthoredMove(value)) });
    },
    handler: (context) =>
      emitAuthoredChange(context, {
        type: "entity.relocated",
        payload: decodeAuthoredMove(context.payload),
      }),
  });
  if (!move.ok) return move;
  for (const action of ["create", "update", "remove"] as const) {
    const decode = (value: unknown, input: WorldKernelInput) =>
      authoredSchedule(
        action,
        value,
        input.branchAuthoringDefinitions?.scheduledRules ?? [],
        input.branchPriorRule,
      );
    const registration = commands.register({
      type: `world.schedule.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: headerScope,
      validatePayload: (value, { input }) => {
        decode(value, input);
      },
      handler: (context) =>
        emitAuthoredChange(context, {
          type: "rule.authored",
          payload: decode(context.payload, context.input),
        }),
    });
    if (!registration.ok) return registration;
  }
  for (const type of ["world.rule.put", "world.rule.remove"] as const) {
    const decode = (value: unknown, input: WorldKernelInput) =>
      decodeAuthoredRule(
        value,
        type === "world.rule.remove",
        worldRegistryIdentity().commands.map(([type, version]) => ({ type, version })),
        input.branchPriorRule,
      );
    const registered = commands.register({
      type,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: headerScope,
      validatePayload: (value, { input }) => decode(value, input),
      handler: (context) =>
        emitAuthoredChange(context, {
          type: "rule.authored",
          payload: decode(context.payload, context.input),
        }),
    });
    if (!registered.ok) return registered;
  }
  const removalId = (state: WorldState, value: unknown) => {
    const id = authoredRemovalId(value, "entity");
    const entity = state.entities.find((candidate) => candidate.objectId === id);
    if (
      !entity ||
      !active(entity) ||
      !canRetire(state, entity) ||
      state.entities.some((e) => e.locationId === id)
    )
      throw new RangeError(
        "retirement requires an active, unoccupied object without needs or contained children",
      );
    return entity.objectId;
  };
  const retire = commands.register({
    type: "world.entity.remove",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    scope: authoredScope,
    validatePayload: (value, { state }) => {
      removalId(state, value);
    },
    handler: (context) =>
      runContainmentCommand(context, "object.retire", {
        schemaVersion: 1,
        objectId: removalId(context.state, context.payload),
        disposition: "discard",
      }),
  });
  if (!retire.ok) return retire;
  for (const type of [
    "world.entity.create",
    "world.entity.update",
    "world.asset-binding.create",
    "world.asset-binding.update",
    "world.asset-binding.remove",
  ] as const) {
    const change = (state: WorldState, payload: unknown, input: WorldKernelInput) => {
      if (!input.branchAuthoringDefinitions)
        throw new TypeError("installed authoring declarations required");
      if (type === "world.entity.update") {
        const object = authoredEntity(state, payload, input.branchAuthoringDefinitions, "update");
        createWorldState({
          ...state,
          entities: state.entities.map((entity) =>
            entity.objectId === object.objectId ? object : entity,
          ),
        });
        return { type: "entity.retyped" as const, payload: { object } };
      }
      if (type === "world.entity.create") {
        return {
          type: "object.created" as const,
          payload: {
            object: authoredEntity(state, payload, input.branchAuthoringDefinitions),
            quantityAdded: 0,
          },
        };
      }
      if (type === "world.asset-binding.remove") {
        const bindingId = authoredRemovalId(payload, "asset-binding");
        if (!state.assetBindings?.some((binding) => binding.bindingId === bindingId))
          throw new RangeError("binding does not exist");
        return { type: "asset.unbound" as const, payload: { bindingId } };
      }
      const create = type === "world.asset-binding.create";
      return {
        type: create ? ("asset.bound" as const) : ("asset.rebound" as const),
        payload: authoredAsset(
          state,
          payload,
          input.branchAuthoringDefinitions,
          create ? "create" : "update",
        ),
      };
    };
    const registered = commands.register({
      type,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: type.startsWith("world.entity.") ? authoredScope : bindingScope,
      validatePayload: (payload, { state, input }) => {
        change(state, payload, input);
      },
      handler: (context) =>
        emitAuthoredChange(context, change(context.state, context.payload, context.input)),
    });
    if (!registered.ok) return registered;
  }
  const seedTransfer = (state: WorldState, payload: unknown, input: WorldKernelInput) => {
    const transfer = authoredSeedTransfer(state, payload, input.pack.pack.policy.previewSeedStock);
    const commandPayload = { schemaVersion: 1 as const, ...transfer };
    const invalidPath =
      transferReferencePath(state, commandPayload) ?? transferAvailablePath(state, commandPayload);
    if (invalidPath) throw new Error(invalidPath);
    return transfer;
  };
  const resourceSeed = commands.register({
    type: "world.resource.seed",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    scope: seedScope,
    validatePayload: (payload, { state, input }) => {
      seedTransfer(state, payload, input);
    },
    handler: (context) =>
      emitAuthoredChange(context, {
        type: "resource.transferred",
        payload: seedTransfer(context.state, context.payload, context.input),
      }),
  });
  if (!resourceSeed.ok) return resourceSeed;
  const rainSeed = commands.register({
    type: "world.environment.seed",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    scope: timedScope,
    validatePayload: decodeAuthoredRain,
    handler: (context) =>
      runWorldCommand(context, {
        ...context.command,
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: decodeAuthoredRain(context.payload) },
      } as WorldCommand),
  });
  if (!rainSeed.ok) return rainSeed;
  return { ok: true };
}
