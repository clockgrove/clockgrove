// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import type { ResourceState } from "../components/catalog/index.js";
import type { WorldEntity } from "../world.js";

export type ContainmentEventData =
  | Readonly<{
      type: "object.created";
      payload: Readonly<{ object: WorldEntity; quantityAdded: number }>;
    }>
  | Readonly<{
      type: "object.retired";
      payload: Readonly<{
        objectId: ObjectId;
        disposition: "discard";
        kind: ResourceState["kind"] | null;
        quantityRemoved: number;
      }>;
    }>
  | Readonly<{
      /** What was broken, marked, opened or used up is as it was before. */
      type: "object.restored";
      payload: Readonly<{ objectId: ObjectId }>;
    }>
  | Readonly<{
      type: "containment.put" | "containment.removed";
      payload: Readonly<{ objectId: ObjectId; containerId: ObjectId }>;
    }>
  | Readonly<{
      type: "containment.transferred";
      payload: Readonly<{ objectId: ObjectId; fromContainerId: ObjectId; toContainerId: ObjectId }>;
    }>
  | Readonly<{
      type: "resource.offered";
      payload: Readonly<{ objectId: ObjectId; kind: ResourceState["kind"]; quantity: number }>;
    }>
  | Readonly<{
      type: "resource.consumed";
      payload: Readonly<{
        objectId: ObjectId;
        kind: ResourceState["kind"];
        quantity: number;
        /**
         * The eater, when the kernel knows it: an actor that eats on arriving at food, or the
         * `consumerId` a `resource.consume` command names. Optional and additive: consumptions
         * journaled before it, and commands that name none, have none, and replay reads them with
         * the eater unknown. The two sources differ: arriving emits `needs.relieved` with it, while a
         * command-named eater is evidence of consumption only, with no relief and no check that the
         * eater is at the holder. A command attributed to an object of the world may name only
         * itself (`resource.consumer@1`).
         */
        consumerId?: ObjectId;
      }>;
    }>
  | Readonly<{
      type: "resource.transferred";
      payload: Readonly<{
        /** The source crop's plot, for policy-free replay of a harvest. */
        plotId?: string;
        fromObjectId: ObjectId;
        toObjectId: ObjectId;
        kind: ResourceState["kind"];
        quantity: number;
      }>;
    }>;
export const CONTAINMENT_EVENT_TYPES = Object.freeze([
  "object.created",
  "object.retired",
  "object.restored",
  "containment.put",
  "containment.removed",
  "containment.transferred",
  "resource.offered",
  "resource.consumed",
  "resource.transferred",
] as const);
