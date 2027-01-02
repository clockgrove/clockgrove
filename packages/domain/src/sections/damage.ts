import type { EventId, ObjectId, SpaceId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import {
  materialQuantitySchema,
  physicsSchema,
  resourceKindSchema,
  spatialTransformSchema,
  spatialTransformWireSchema,
} from "../components/catalog/index.js";
import { declare } from "../events/declaration.js";
import { WORLD_MAX_THINGS } from "../lifecycle/lifecycle.js";
import { FACT_SIZES, PART_KINDS, STRUCTURE_PARTS } from "../matter.js";
import {
  type OutstandingBreak,
  type PhysicalDamage,
  replayPhysicalDamage,
} from "../physical-damage.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";

import type { WorldEvent } from "../world.js";

export function isStructuralContact(event: WorldEvent): boolean {
  return event.type === "structure.damaged" && event.payload.damage?.harm !== undefined;
}

const event = z
  .string()
  .min(1)
  .refine((id) => id === id.trim());
const supports = z
  .array(event)
  .max(STRUCTURE_PARTS)
  .refine((ids) => new Set(ids).size === ids.length)
  .readonly();
const structureShape = (
  position: typeof spatialTransformSchema | typeof spatialTransformWireSchema,
) =>
  z
    .array(
      z
        .strictObject({
          id: event,
          part: z.enum(PART_KINDS),
          build: z.strictObject({ site: event, interior: event }).readonly().optional(),
          standingAt: position.optional(),
          bears: materialQuantitySchema,
          restsOn: supports,
          joinedTo: supports,
        })
        .readonly(),
    )
    .min(1)
    .max(STRUCTURE_PARTS)
    .refine((parts) => {
      // Lost parts stay in the graph so a fall can follow the supports to the ground.
      const remaining = new Map(parts.map((p) => [p.id, p]));
      if (remaining.size !== parts.length) return false;
      const grounded = new Set<string>();
      while (remaining.size) {
        const before = remaining.size;
        for (const [id, part] of remaining) {
          if ([...part.restsOn, ...part.joinedTo].every((key) => grounded.has(key))) {
            grounded.add(id);
            remaining.delete(id);
          }
        }
        if (remaining.size === before) return false;
      }
      return true;
    }, "Support must lead to ground through known parts")
    .readonly();
const structure = structureShape(spatialTransformSchema);
const wireStructure = structureShape(spatialTransformWireSchema);
const damage = z
  .strictObject({
    cause: event,
    /** The holder took the damage, so none of its stores bears it. */
    holder: z.literal(true).optional(),
    uses: materialQuantitySchema.optional(),
    fallen: event.optional(),
    step: z.enum(["whole", "marked", "cracked"]).optional(),
    mended: z.literal(true).optional(),
    mass: materialQuantitySchema.refine((value) => value > 0).optional(),
    piece: z
      .strictObject({
        from: event,
        origin: event.optional(),
        name: z.string().min(1),
        description: z.string().min(1),
        depth: z.int().positive(),
        heap: z.boolean(),
        size: z.enum(FACT_SIZES).optional(),
        secret: z.array(z.enum(["size", "mass", "material", "condition"])).readonly(),
        /** The made thing it is part of, which all its pieces mended together are again. */
        whole: z
          .strictObject({
            objectId: event,
            archetypeId: event,
            resource: z
              .strictObject({
                kind: resourceKindSchema,
                quantity: materialQuantitySchema.refine((value) => value > 0),
              })
              .readonly(),
            mass: materialQuantitySchema.refine((value) => value > 0),
            partOf: event.optional(),
            individual: z
              .strictObject({ name: z.string().min(1) })
              .readonly()
              .optional(),
            physics: physicsSchema.optional(),
          })
          .readonly()
          .optional(),
      })
      .readonly()
      .optional(),
  })
  .readonly();

declare module "../section.js" {
  interface WorldSections {
    damage: {
      thing: "damage";
      state: "structure" | "breaks";
      command: "structure";
      events: {
        readonly type: "structure.damaged";
        readonly payload: {
          readonly cause: EventId;
          readonly root: string;
          readonly loss: "fire" | "water";
          readonly setter?: string;
          readonly damage?: PhysicalDamage;
          readonly change?: {
            readonly objectId: ObjectId;
            readonly spaceId: SpaceId;
            readonly how: string;
            readonly from: string;
            readonly to: string;
            readonly by?: string;
            readonly on?: string;
          };
          readonly notice?: {
            readonly prior: readonly unknown[];
            readonly origin: SpaceId;
            readonly originLit: boolean;
            readonly lit: boolean;
          };
        };
      };
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly breaks?: readonly OutstandingBreak[];
    readonly structure?: z.infer<typeof structure>;
  }
  interface WorldEntity {
    readonly damage?: z.infer<typeof damage>;
  }
}

export const damageSection: WorldSection<"damage"> = {
  id: "damage",
  events: { "structure.damaged": declare(1, null, null, null) },
  reduce(state, event, advanced) {
    const { damage } = event.payload;
    return damage ? replayPhysicalDamage(state, advanced, damage) : advanced;
  },
  state: {
    breaks: {
      ends: true,
      check(state) {
        if (!state.breaks) return;
        if (
          state.breaks.length > WORLD_MAX_THINGS ||
          new Set(state.breaks.map((b) => b.thing.objectId)).size !== state.breaks.length
        )
          throw new DomainValidationError(
            "state.breaks",
            "expected distinct outstanding breaks within the world limit",
          );
      },
    },
    structure: {
      check: (state) => validateOwnedPart(state.structure, structure.parse),
      decode: (value) => wireStructure.parse(value),
    },
  },
  thing: {
    damage: {
      check: (thing) => validateOwnedPart(thing.damage, damage.parse),
      kept: () => true,
      decode: (value) => damage.parse(value),
    },
  },
};
