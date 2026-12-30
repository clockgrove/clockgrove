import {
  authoredSeedTransfer,
  CONTAINMENT_COMMAND_TYPES,
  type ContainmentPayload,
  closedWorldRefusal,
  type WorldBehaviorPolicy,
} from "@clockgrove/domain";
import { consumeScope, thingsScope } from "../scopes.js";
import { isAsh } from "../visitor/ash.js";
import type { WorldActs } from "./acts.js";
import {
  addResourceQuantityChanges,
  checkResourceQuantityConservation,
  emptyResourceQuantityChanges,
  RESOURCE_CONSERVATION_INVARIANT,
  RESOURCE_CONSERVATION_VERSION,
} from "./conservation.js";
import { withoutVersion } from "./events.js";
import { transferAvailablePath, transferBatchPath } from "./transfers.js";

export const resourceActs: WorldActs = {
  acts: {
    "resource.offer": {
      scope: thingsScope("objectId"),
      emits: ["resource.offered"],
      run: ({ payload, emit }) => {
        emit({ type: "resource.offered", payload: withoutVersion(payload) });
      },
    },
    "resource.consume": {
      scope: consumeScope,
      emits: ["resource.consumed"],
      bringsDecisionsForward: true,
      run: ({ payload, emit }) => {
        emit({ type: "resource.consumed", payload: withoutVersion(payload) });
      },
    },
    "object.give": {
      scope: thingsScope("fromObjectId", "toObjectId"),
      emits: ["resource.transferred"],
      bringsDecisionsForward: true,
      run: ({ payload, emit }) => {
        emit({ type: "resource.transferred", payload: withoutVersion(payload) });
      },
    },
    "resource.transfer": {
      scope: thingsScope("fromObjectId", "toObjectId"),
      emits: ["resource.transferred"],
      bringsDecisionsForward: true,
      run: ({ payload, emit }) => {
        emit({ type: "resource.transferred", payload: withoutVersion(payload) });
      },
    },
  },
  checks: [
    {
      order: 130,
      register: ({ invariants }) =>
        invariants.register({
          name: "resource.closed-world",
          version: 1,
          readsPolicy: false,
          check: ({ events }) => {
            const index = events.findIndex(
              (event) =>
                event.type === "resource.offered" ||
                event.type === "resource.appeared" ||
                (event.type === "object.created" &&
                  (event.payload.quantityAdded !== 0 ||
                    (event.payload.object.resource?.quantity ?? 0) !== 0)),
            );
            return index < 0 ? undefined : `events[${index}].type`;
          },
        }),
    },
    {
      order: 140,
      register: ({ registerPre }) =>
        registerPre("resource.closed-world", ({ payload, command }) =>
          closedWorldRefusal({ type: command.type, payload }),
        ),
    },
    // A consumption's named eater becomes the event's actor, which perceives it and may learn from
    // it, so a command attributed to an object of the world (an actor's own command) may name only
    // itself; one attributed to an authority outside the world (an operator, a scenario) may name any.
    {
      order: 150,
      register: ({ registerPre }) =>
        registerPre("resource.consumer", ({ state, payload, input, command }) => {
          if (command.type !== "resource.consume") return undefined;
          const consumerId = (payload as ContainmentPayload<"resource.consume">).consumerId;
          const sender = input.attribution.effectiveActorId;
          return consumerId !== undefined &&
            consumerId !== sender &&
            state.entities.some((entity) => entity.objectId === sender)
            ? "payload.consumerId"
            : undefined;
        }),
    },
    {
      order: 190,
      register: ({ preconditions }) =>
        preconditions.register({
          name: "object.gift-accepted",
          version: 1,
          commands: ["object.give"],
          check: ({ input, payload, state }) => {
            const gift = payload as ContainmentPayload<"object.give">;
            const routes = input.pack.pack.policy.processes?.filter(
              ({ command }) =>
                command.type === "resource.transfer" &&
                command.payload.fromObjectId === gift.fromObjectId &&
                command.payload.toObjectId === gift.toObjectId &&
                command.payload.kind === gift.kind,
            );
            if (!routes?.length) return "payload.toObjectId";
            if (!routes.some(({ principalId }) => principalId === input.attribution.principalId))
              return "payload.fromObjectId";
            // No cross-space or container access is implied by a replenishment route.
            for (const key of ["fromObjectId", "toObjectId"] as const) {
              const holder = state.entities.find((entity) => entity.objectId === gift[key]);
              if (holder?.spaceId !== gift.spaceId || holder.containment?.containerId !== undefined)
                return `payload.${key}`;
            }
            return undefined;
          },
        }),
    },
    {
      order: 200,
      register: ({ registerPre }) =>
        registerPre("resource.available-and-bounded", ({ state, payload, command }) => {
          if (command.type === "purchase.grant") {
            const p = payload as ContainmentPayload<"purchase.grant">;
            const holder = state.entities.find((entity) => entity.objectId === p.objectId)!;
            if (isAsh(state, p.objectId)) return "payload.objectId";
            if (holder.resource?.kind !== p.kind) return "payload.kind";
            return holder.resource.quantity > Number.MAX_SAFE_INTEGER - p.quantity
              ? "payload.quantity"
              : undefined;
          }
          if (command.type === "resource.transfer" || command.type === "object.give")
            return transferAvailablePath(state, payload as ContainmentPayload<"resource.transfer">);
          if (!command.type.startsWith("resource.")) return undefined;
          const p = payload as ContainmentPayload<"resource.transfer"> &
            ContainmentPayload<"resource.offer">;
          const source = state.entities.find(
            (entity) => entity.objectId === (p.objectId ?? p.fromObjectId),
          )!;
          if (command.type === "resource.offer" && isAsh(state, source.objectId))
            return "payload.objectId";
          if (source.resource?.kind !== p.kind) return "payload.kind";
          if (command.type !== "resource.offer" && source.resource.quantity < p.quantity)
            return "payload.quantity";
          if (
            command.type === "resource.offer" &&
            source.resource.quantity > Number.MAX_SAFE_INTEGER - p.quantity
          )
            return "payload.quantity";
          return undefined;
        }),
    },
    {
      order: 210,
      register: ({ registerPre }) =>
        registerPre(
          "resource.perishable-single-batch",
          ({ state, payload, command, input }) => {
            if (command.type === "world.resource.seed")
              return transferBatchPath(state, {
                schemaVersion: 1,
                ...authoredSeedTransfer(state, payload, input.pack.pack.policy.previewSeedStock),
              });
            if (command.type === "resource.transfer" || command.type === "object.give")
              return transferBatchPath(state, payload as ContainmentPayload<"resource.transfer">);
            if (
              command.type !== "resource.offer" &&
              command.type !== "resource.transfer" &&
              command.type !== "purchase.grant"
            )
              return undefined;
            const p = payload as { objectId?: string; toObjectId?: string };
            const offer = command.type === "resource.offer" || command.type === "purchase.grant";
            const id = offer ? p.objectId : p.toObjectId;
            if (state.ecology?.perishables.some((entry) => entry.objectId === id) !== true)
              return undefined;
            const holder = state.entities.find((entity) => entity.objectId === id);
            return (holder?.resource?.quantity ?? 0) > 0
              ? offer
                ? "payload.objectId"
                : "payload.toObjectId"
              : undefined;
          },
          [...CONTAINMENT_COMMAND_TYPES, "world.resource.seed"],
        ),
    },
    {
      order: 250,
      register: ({ invariants }) =>
        invariants.register({
          name: RESOURCE_CONSERVATION_INVARIANT,
          version: RESOURCE_CONSERVATION_VERSION,
          readsPolicy: false,
          check: ({ initial, state, events }) => {
            const changes = emptyResourceQuantityChanges();
            addResourceQuantityChanges(changes, events);
            return checkResourceQuantityConservation(initial, state, changes);
          },
        }),
    },
  ],
};

/** A vessel's draw capacity: its declared one, or less when it is also a smaller ecology water holder. */
export function vesselCapacity(policy: WorldBehaviorPolicy, vesselObjectId: string): number {
  const declared = policy.plots!.water!.vessels.find(
    (vessel) => vessel.objectId === vesselObjectId,
  )!.capacity;
  const holder = policy.ecology?.waterHolders?.find((entry) => entry.objectId === vesselObjectId);
  return holder === undefined ? declared : Math.min(declared, holder.capacity);
}
