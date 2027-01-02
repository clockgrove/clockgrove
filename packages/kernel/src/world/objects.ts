import type { ObjectId } from "@clockgrove/contracts";
import {
  type ContainmentPayload,
  createWorldState,
  isCharacter,
  planSettlement,
  type WorldEntity,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { createScope, thingsScope } from "../scopes.js";
import type { WorldActs } from "./acts.js";
import { worldContinuousAt } from "./continuous.js";
import { withoutVersion } from "./events.js";
import { emitOccupantLocation, settleOccupant, shelterOccupancyChanges } from "./shelter.js";
import {
  active,
  entitiesById,
  entityPath,
  removedEntityDisagreement,
  withoutThings,
} from "./things.js";

export const objectActs: WorldActs = {
  acts: {
    "object.move_within_space": {
      scope: thingsScope("objectId"),
      emits: [
        "object.settled",
        "needs.changed",
        "wellbeing.integrated",
        "growth.integrated",
        "location.changed",
      ],
      dwellEvent: "object.settled",
      run: ({ context, state, input, payload, emit }) => {
        const move = payload as ContainmentPayload<"object.move_within_space">;
        const plan = planSettlement(state, move, input.attribution);
        if (!plan.ok) throw new RangeError("settlement was not validated");
        const after = {
          ...state,
          entities: state.entities.map((entity) =>
            entity.objectId === move.objectId ? plan.entity : entity,
          ),
        };
        const changes = shelterOccupancyChanges(
          state,
          after,
          move.objectId,
          plan.entity.shelter !== undefined && input.pack.pack.policy.utility !== undefined,
          true,
        );
        if (changes.length) {
          const continuous = worldContinuousAt(
            state,
            input.pack.pack.policy,
            state.simulationTime,
            new Set(changes.map(({ occupant }) => occupant.objectId)),
          );
          for (const { occupant } of changes) settleOccupant(state, continuous, emit, occupant);
        }
        emit({ type: "object.settled", payload: withoutVersion(move) });
        for (const { occupant, locationId } of changes)
          emitOccupantLocation(context, emit, occupant.objectId, locationId);
      },
    },
    "object.create": {
      scope: createScope,
      emits: [
        "object.created",
        "needs.changed",
        "wellbeing.integrated",
        "growth.integrated",
        "location.changed",
      ],
      emitsVersion: 2,
      run: ({ context, state, payload, emit, reconcile }) => {
        const value = (payload as ContainmentPayload<"object.create">).object;
        const { spatial, ...rest } = value;
        const object = createWorldState({
          ...withoutThings(state),
          entities: [
            {
              ...rest,
              objectId: value.objectId as ObjectId,
              ...spatial,
              lifecycle: { status: "active" },
            } as WorldEntity,
          ],
        }).entities[0]!;
        emit({
          type: "object.created",
          payload: { object, quantityAdded: object.resource?.quantity ?? 0 },
        });
        reconcile(context.workingState(), object.objectId, true);
      },
    },
    "object.restore": {
      scope: thingsScope("objectId"),
      emits: ["object.restored"],
      run: ({ payload, emit }) => {
        emit({ type: "object.restored", payload: withoutVersion(payload) });
      },
    },
    // Retiring a shelter integrates and evicts whatever is in it first.
    "object.retire": {
      scope: thingsScope("objectId"),
      emits: [
        "needs.changed",
        "wellbeing.integrated",
        "growth.integrated",
        "location.changed",
        "object.retired",
      ],
      emitsVersion: 2,
      dwellEvent: "object.retired",
      bringsDecisionsForward: true,
      run: ({ state, payload, emit, find, reconcile }) => {
        const p = payload as ContainmentPayload<"object.retire">;
        const entity = find(p.objectId);
        reconcile(
          {
            ...state,
            entities: state.entities.filter((candidate) => candidate.objectId !== entity.objectId),
          },
          entity.objectId,
        );
        emit({
          type: "object.retired",
          payload: {
            objectId: entity.objectId,
            disposition: p.disposition,
            kind: entity.resource?.kind ?? null,
            quantityRemoved: entity.resource?.quantity ?? 0,
          },
        });
      },
    },
  },
  checks: [
    {
      order: 30,
      register: ({ registerPre }) =>
        registerPre("physics.settlement", ({ state, payload, input, command }) => {
          if (command.type !== "object.move_within_space") return undefined;
          const move = payload as ContainmentPayload<"object.move_within_space">;
          if (
            !input.authorizedSpaceId ||
            !state.entities.some(
              (entity) =>
                entity.objectId === move.objectId && entity.spaceId === input.authorizedSpaceId,
            )
          )
            return "payload.objectId";
          const plan = planSettlement(state, move, input.attribution);
          return plan.ok ? undefined : plan.path;
        }),
    },
    {
      order: 188,
      register: ({ registerPre }) =>
        registerPre(
          "object.restorable",
          ({ state, payload, input }) => {
            const { objectId } = payload as ContainmentPayload<"object.restore">;
            const thing = state.entities.find((entity) => entity.objectId === objectId);
            const { lead: _lead, ...harm } = thing?.useCondition ?? {};
            if (Object.keys(harm).length === 0) return "payload.objectId";
            // Only the world's owner puts things back; what a character does to them is an act of its own.
            return isCharacter(
              state.entities.find(
                (entity) => entity.objectId === input.attribution.effectiveActorId,
              ),
            )
              ? "attribution.effectiveActorId"
              : undefined;
          },
          ["object.restore"],
        ),
    },
    {
      order: 230,
      register: ({ invariants }) =>
        invariants.register({
          name: "object.immutable-scope",
          version: 1,
          readsPolicy: false,
          check: ({ initial, state, events }) => {
            for (const key of ["tenantId", "worldId", "timelineId", "partitionId"] as const)
              if (initial[key] !== state[key]) return `state.${key}`;
            const departed = events.flatMap((event) =>
              event.type === "place.departed"
                ? event.payload.cargo.entities.map(({ objectId }) => objectId)
                : event.type === "structure.damaged"
                  ? [...(event.payload.damage?.removed ?? [])]
                  : [],
            );
            if (removedEntityDisagreement(initial, state, departed)) return "state.entities";
            // Entity scope is inherited exclusively from its immutable partition envelope.
            for (const entity of state.entities)
              for (const key of ["tenantId", "worldId", "timelineId", "partitionId"])
                if (Object.hasOwn(entity, key)) return `${entityPath(state, entity)}.${key}`;
            return undefined;
          },
        }),
    },
    {
      order: 240,
      register: ({ invariants }) =>
        invariants.register({
          name: "object.lifecycle",
          version: 1,
          readsPolicy: false,
          check: ({ initial, state }) => {
            const initialById = entitiesById(initial.entities);
            const activeParents = new Set<string>();
            for (const entity of state.entities) {
              const parentId = entity.containment?.containerId;
              if (parentId !== undefined && active(entity)) activeParents.add(parentId);
            }
            for (const [index, entity] of state.entities.entries()) {
              const path = `state.entities[${index}]`;
              const before = initialById.get(entity.objectId);
              if (
                before !== undefined &&
                !active(before) &&
                canonicalSerialize(before) !== canonicalSerialize(entity)
              )
                return path;
              if (!active(entity) && activeParents.has(entity.objectId))
                return `${path}.lifecycle.status`;
              if (
                !active(entity) &&
                (entity.resource?.quantity ?? 0) !== 0 &&
                before?.lifecycle?.status !== entity.lifecycle?.status
              )
                return `${path}.resource.quantity`;
            }
            return undefined;
          },
        }),
    },
  ],
};
