import { isAsh } from "../visitor/ash.js";
import type { ObjectId } from "@clockgrove/contracts";
import { type ContainmentPayload, createWorldState, type WorldEntity } from "@clockgrove/domain";
import { thingsScope } from "../scopes.js";
import type { WorldActs } from "./acts.js";
import { withoutVersion } from "./events.js";
import { executing } from "./executing.js";
import { emitGift } from "./ownership.js";
import { active, canRetire, children, entitiesById, withoutThings } from "./things.js";
import { transferReferencePath } from "./transfers.js";

export const containerActs: WorldActs = {
  acts: {
    "containment.put": {
      scope: thingsScope("objectId", "containerId"),
      emits: ["containment.put", "ownership.passed"],
      emitsVersion: 2,
      run: (act) => {
        const { objectId, containerId } = act.payload as ContainmentPayload<"containment.put">;
        act.emit({ type: "containment.put", payload: withoutVersion(act.payload) });
        emitGift(act, objectId, containerId);
      },
    },
    "containment.remove": {
      scope: thingsScope("objectId", "containerId"),
      emits: ["containment.removed"],
      run: ({ payload, emit }) => {
        emit({ type: "containment.removed", payload: withoutVersion(payload) });
      },
    },
    "containment.transfer": {
      scope: thingsScope("objectId", "fromContainerId", "toContainerId"),
      emits: ["containment.transferred", "ownership.passed"],
      emitsVersion: 2,
      run: (act) => {
        const { objectId, toContainerId } =
          act.payload as ContainmentPayload<"containment.transfer">;
        act.emit({ type: "containment.transferred", payload: withoutVersion(act.payload) });
        emitGift(act, objectId, toContainerId);
      },
    },
  },
  checks: [
    {
      order: 170,
      register: ({ registerPre }) =>
        registerPre("containment.fixture-and-references", ({ state, payload, input, command }) => {
          if (input.continuation !== undefined) return "continuation";
          // A refund of a holder since retired removes nothing; it is still recorded.
          if (command.type === "purchase.refund") return undefined;
          if (command.type === "resource.transfer" || command.type === "object.give")
            return transferReferencePath(state, payload as ContainmentPayload<"resource.transfer">);
          const p = payload as Record<string, unknown>;
          if (command.type === "object.create") {
            const value = (payload as ContainmentPayload<"object.create">).object;
            if (state.entities.some((entity) => entity.objectId === value.objectId))
              return "payload.object.objectId";
            if (!input.pack.pack.archetypes.includes(value.archetypeId))
              return "payload.object.archetypeId";
            if (value.spatial.locationId !== undefined) return "payload.object.spatial.locationId";
            // The new thing is checked in a state of its own, where a binding would name nothing.
            if (
              (state.assetBindings?.length ?? 0) + (executing.place?.elsewhere.assetBindings ?? 0) >
              0
            )
              return "payload.object.spatial.pose";
            try {
              createWorldState({
                ...withoutThings(state),
                entities: [
                  {
                    ...value,
                    ...value.spatial,
                    objectId: value.objectId as ObjectId,
                  } as WorldEntity,
                ],
              });
            } catch {
              return "payload.object.spatial.pose";
            }
            if (value.containment?.containerId !== undefined) {
              const parent = state.entities.find(
                (entity) => entity.objectId === value.containment!.containerId,
              );
              if (
                parent === undefined ||
                isAsh(state,parent.objectId) ||
                !active(parent) ||
                parent.containment === undefined
              )
                return "payload.object.containment.containerId";
              if (parent.spaceId !== value.spatial.spaceId) return "payload.object.spatial.spaceId";
              if (children(state, parent.objectId).length >= parent.containment.capacity)
                return "payload.object.containment.containerId";
            }
            return undefined;
          }
          for (const key of [
            "objectId",
            "containerId",
            "fromContainerId",
            "toContainerId",
            "fromObjectId",
            "toObjectId",
          ]) {
            if (p[key] === undefined) continue;
            const entity = state.entities.find((candidate) => candidate.objectId === p[key]);
            if (entity === undefined || !active(entity)) return `payload.${key}`;
          }
          return undefined;
        }),
    },
    {
      order: 180,
      register: ({ registerPre }) =>
        registerPre("containment.operation", ({ state, payload, command }) => {
          const p = payload as Record<string, string>;
          const object = state.entities.find((entity) => entity.objectId === p.objectId);
          if (command.type === "object.retire" && !canRetire(state, object!))
            return "payload.objectId";
          if (!command.type.startsWith("containment.")) return undefined;
          if (object!.containment === undefined) return "payload.objectId";
          const old = object!.containment.containerId;
          if (command.type === "containment.put" && old !== undefined) return "payload.objectId";
          if (command.type !== "containment.put" && old !== (p.containerId ?? p.fromContainerId))
            return command.type === "containment.remove"
              ? "payload.containerId"
              : "payload.fromContainerId";
          if (command.type === "containment.remove") return undefined;
          const key = command.type === "containment.put" ? "containerId" : "toContainerId";
          const destination = state.entities.find((entity) => entity.objectId === p[key])!;
          if (
            isAsh(state,destination.objectId) ||
            destination.containment === undefined
          )
            return `payload.${key}`;
          if (destination.spaceId !== object!.spaceId) return `payload.${key}`;
          if (children(state, destination.objectId).length >= destination.containment.capacity)
            return `payload.${key}`;
          let ancestor: WorldEntity | undefined = destination;
          const seen = new Set<string>();
          while (ancestor !== undefined) {
            if (ancestor.objectId === object!.objectId || seen.has(ancestor.objectId))
              return `payload.${key}`;
            seen.add(ancestor.objectId);
            ancestor = state.entities.find(
              (entity) => entity.objectId === ancestor!.containment?.containerId,
            );
          }
          return undefined;
        }),
    },
    {
      order: 220,
      register: ({ invariants }) =>
        invariants.register({
          name: "containment.structure",
          version: 1,
          readsPolicy: false,
          check: ({ state }) => {
            const byId = entitiesById(state.entities);
            const sound = new Set<WorldEntity>();
            const childCounts = new Map<string, number>();
            for (const entity of state.entities) {
              const parentId = entity.containment?.containerId;
              if (parentId !== undefined)
                childCounts.set(parentId, (childCounts.get(parentId) ?? 0) + 1);
            }
            for (const [index, entity] of state.entities.entries()) {
              const path = `state.entities[${index}]`;
              if (typeof entity.spaceId !== "string" || entity.spaceId.length === 0)
                return `${path}.spaceId`;
              const containment = entity.containment;
              if (containment === undefined) continue;
              if (!Number.isSafeInteger(containment.capacity) || containment.capacity < 1)
                return `${path}.containment.capacity`;
              if ((childCounts.get(entity.objectId) ?? 0) > containment.capacity)
                return `${path}.containment.capacity`;
              // A chain already found sound ends the walk, so each entity is walked once overall.
              let ancestor: WorldEntity | undefined = entity;
              const seen = new Set<string>();
              const chain: WorldEntity[] = [];
              while (ancestor?.containment?.containerId !== undefined && !sound.has(ancestor)) {
                if (seen.has(ancestor.objectId)) return `${path}.containment.containerId`;
                seen.add(ancestor.objectId);
                chain.push(ancestor);
                const parent: WorldEntity | undefined = byId.get(ancestor.containment.containerId);
                if (parent?.containment === undefined || !active(parent))
                  return `${path}.containment.containerId`;
                if (parent.spaceId !== entity.spaceId) return `${path}.spaceId`;
                ancestor = parent;
              }
              for (const link of chain) sound.add(link);
            }
            return undefined;
          },
        }),
    },
  ],
};
