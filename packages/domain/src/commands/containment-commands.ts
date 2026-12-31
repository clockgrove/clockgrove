// package-export: *

import type { CommandEnvelope } from "@clockgrove/contracts";
import { z } from "zod";
import {
  containmentSchema,
  materialQuantitySchema,
  resourceKindSchema,
  resourceSchema,
  shelterSchema,
  spatialTransformSchema,
  weatherExposureSchema,
} from "../components/catalog/index.js";
import { deliveryActionSchema } from "../deliveries.js";
import { PLOT_USES } from "../plots.js";
import { TRADE_PAYLOAD_SCHEMAS } from "../trades.js";
import { holderSchema } from "../visitor-body.js";

const objectId = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const positive = materialQuantitySchema.refine((value) => value > 0);
const version = z.literal(1);
const coordinate = z
  .string()
  .max(17)
  .regex(/^(?:0|-?[1-9][0-9]*)$/u)
  .refine((value) => Number.isSafeInteger(Number(value)));
export const settlementSchema = z.strictObject({
  objectId,
  pose: z
    .strictObject({
      frameId: objectId,
      frameVersion: z.number().int().positive(),
      coordinates: z
        .union([z.tuple([coordinate, coordinate]), z.tuple([coordinate, coordinate, coordinate])])
        .readonly(),
    })
    .readonly(),
});
const transfer = z.strictObject({
  schemaVersion: version,
  fromObjectId: objectId,
  toObjectId: objectId,
  kind: resourceKindSchema,
  quantity: positive,
});
/** A purchase the developer's checkout completed (issue 329); a refund repeats its fields. */
const purchasePayload = z
  .strictObject({
    schemaVersion: version,
    purchaseId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u),
    principalId: objectId,
    objectId,
    kind: resourceKindSchema,
    quantity: positive.refine((value) => value <= 1_000_000),
  })
  .readonly();
/** Fixtures cannot introduce needs, schedules, arbitrary scope or location mutations. */
export const fixtureObjectSchema = z
  .strictObject({
    objectId,
    archetypeId: objectId,
    spatial: spatialTransformSchema,
    containment: containmentSchema.optional(),
    resource: resourceSchema.optional(),
    shelter: shelterSchema.optional(),
    weatherProtection: weatherExposureSchema.optional(),
  })
  .readonly();
export const CONTAINMENT_PAYLOAD_SCHEMAS = Object.freeze({
  "boundary.exchange": z
    .strictObject({
      schemaVersion: version,
      boundaryId: objectId,
      actorId: objectId,
      objectId,
      kind: resourceKindSchema,
      direction: z.enum(["import", "export"]),
      quantity: positive,
      // Where a paying boundary's payment lands; required exactly on a paying boundary's export.
      paymentObjectId: objectId.optional(),
    })
    .readonly(),
  "surface.interact": z
    .strictObject({
      schemaVersion: version,
      actorId: objectId,
      zoneId: objectId,
      interactionId: objectId,
      intensity: z.number().int().min(1).max(10000),
      point: z.strictObject({
        u: z.number().int().min(0).max(10000),
        v: z.number().int().min(0).max(10000),
      }),
    })
    .readonly(),
  "surface.repair": z
    .strictObject({
      schemaVersion: version,
      zoneId: objectId,
      reason: objectId,
    })
    .readonly(),
  "object.move_within_space": settlementSchema.extend({ schemaVersion: version }).readonly(),
  "object.create": z
    .strictObject({ schemaVersion: version, object: fixtureObjectSchema })
    .readonly(),
  "object.retire": z
    .strictObject({ schemaVersion: version, objectId, disposition: z.literal("discard") })
    .readonly(),
  /** The world's owner puts back what use did to a thing; no character may. */
  "object.restore": z.strictObject({ schemaVersion: version, objectId }).readonly(),
  /** An owner lets someone do as they like with a thing, or no longer ([ownership](../../docs/ownership.md)). */
  "object.allow": z
    .strictObject({
      schemaVersion: version,
      actorId: objectId,
      objectId,
      to: holderSchema,
      allowed: z.boolean(),
    })
    .readonly(),
  "containment.put": z
    .strictObject({ schemaVersion: version, objectId, containerId: objectId })
    .readonly(),
  "containment.remove": z
    .strictObject({ schemaVersion: version, objectId, containerId: objectId })
    .readonly(),
  "containment.transfer": z
    .strictObject({
      schemaVersion: version,
      objectId,
      fromContainerId: objectId,
      toContainerId: objectId,
    })
    .readonly(),
  "resource.offer": z
    .strictObject({
      schemaVersion: version,
      objectId,
      kind: resourceKindSchema,
      quantity: positive,
    })
    .readonly(),
  "resource.consume": z
    .strictObject({
      schemaVersion: version,
      objectId,
      kind: resourceKindSchema,
      quantity: positive,
      /**
       * The eater, optional and additive: a command without it names none, as before. Evidence of
       * consumption only (no `needs.relieved`); a command attributed to an object of the world may
       * name only itself (`resource.consumer@1`).
       */
      consumerId: objectId.optional(),
    })
    .readonly(),
  /** Part of an amount becomes a thing of its own ([amounts](../../docs/amounts.md)). */
  "amount.divide": z
    .strictObject({ schemaVersion: version, objectId, quantity: positive })
    .readonly(),
  /** All of one amount goes into another of its kind. */
  "amount.join": z
    .strictObject({ schemaVersion: version, fromObjectId: objectId, toObjectId: objectId })
    .readonly(),
  /** One leaves its group and becomes an individual. */
  "amount.single": z.strictObject({ schemaVersion: version, objectId }).readonly(),
  "amount.make": z
    .strictObject({
      schemaVersion: version,
      actorId: objectId,
      recipeId: objectId,
      times: positive,
      // Decision: as many heaps as a recipe may use kinds.
      fromObjectIds: z
        .array(objectId)
        .min(1)
        .max(16)
        .refine((ids) => new Set(ids).size === ids.length),
      /** What is made goes in here; absent, it becomes a thing of its own. */
      intoObjectId: objectId.optional(),
    })
    .readonly(),
  /** One turn of a declared rule, which only the world's clock may take. */
  "amount.settle": z
    .strictObject({
      schemaVersion: version,
      objectId,
      kind: resourceKindSchema,
      change: z.enum(["make", "use"]),
      quantity: positive,
      /** `quantity` is for each unit this amount has. */
      perObjectId: objectId.optional(),
      /** Conditions on the holder and its environment at the process boundary. */
      when: z
        .strictObject({
          burning: z.literal(true).optional(),
          phases: z.array(objectId).min(1).max(16).optional(),
          temperatures: z.array(objectId).min(1).max(16).optional(),
        })
        .refine((when) => Object.keys(when).length > 0)
        .optional(),
    })
    .readonly(),
  "plot.grant": z
    .strictObject({
      schemaVersion: version,
      plotId: objectId,
      actorId: objectId,
      granteeActorId: objectId,
      // Empty revokes the grantee's grant; the event lists the uses sorted.
      uses: z
        .array(z.enum(PLOT_USES))
        .max(PLOT_USES.length)
        .refine((uses) => new Set(uses).size === uses.length),
    })
    .readonly(),
  "plot.water": z
    .strictObject({
      schemaVersion: version,
      plotId: objectId,
      actorId: objectId,
      fromObjectId: objectId,
      quantity: positive,
    })
    .readonly(),
  "plot.harvest": z
    .strictObject({
      schemaVersion: version,
      plotId: objectId,
      actorId: objectId,
      toObjectId: objectId,
      quantity: positive,
    })
    .readonly(),
  "plot.clear": z
    .strictObject({ schemaVersion: version, plotId: objectId, actorId: objectId })
    .readonly(),
  "plot.plant": z
    .strictObject({ schemaVersion: version, plotId: objectId, actorId: objectId })
    .readonly(),
  "plot.claim": z
    .strictObject({ schemaVersion: version, plotId: objectId, actorId: objectId })
    .readonly(),
  "plot.release": z
    .strictObject({ schemaVersion: version, plotId: objectId, actorId: objectId })
    .readonly(),
  "water.draw": z
    .strictObject({
      schemaVersion: version,
      actorId: objectId,
      sourceObjectId: objectId,
      vesselObjectId: objectId,
    })
    .readonly(),
  "delivery.act": z
    .strictObject({ schemaVersion: version, actorId: objectId, action: deliveryActionSchema })
    .readonly(),
  ...TRADE_PAYLOAD_SCHEMAS,
  "purchase.grant": purchasePayload,
  "purchase.refund": purchasePayload,
  "shop.pay": z
    .discriminatedUnion("purpose", [
      z.strictObject({
        schemaVersion: version,
        actorId: objectId,
        payeeId: objectId,
        purseId: objectId,
        tillId: objectId,
        purpose: z.enum(["wages", "rent"]),
        quantity: positive,
      }),
      z.strictObject({
        schemaVersion: version,
        actorId: objectId,
        payeeId: objectId,
        purseId: objectId,
        tillId: objectId,
        purpose: z.literal("sale"),
        stockId: objectId,
        receiveId: objectId,
        quantity: positive,
        unitPrice: positive,
      }),
    ])
    .readonly(),
  "resource.transfer": transfer.readonly(),
  "object.give": transfer.extend({ spaceId: objectId, quantity: z.literal(1) }).readonly(),
});
export type ContainmentCommandType = keyof typeof CONTAINMENT_PAYLOAD_SCHEMAS;
export type ContainmentPayload<T extends ContainmentCommandType = ContainmentCommandType> = z.infer<
  (typeof CONTAINMENT_PAYLOAD_SCHEMAS)[T]
>;
export type ContainmentCommand = {
  [T in ContainmentCommandType]: CommandEnvelope<T, ContainmentPayload<T>>;
}[ContainmentCommandType];
export const CONTAINMENT_COMMAND_TYPES = Object.freeze(
  Object.keys(CONTAINMENT_PAYLOAD_SCHEMAS) as ContainmentCommandType[],
);
