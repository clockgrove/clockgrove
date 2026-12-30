import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import { lightProperties } from "../people.js";
import type { WorldSection } from "../section.js";
import type { SemanticPose } from "../spatial.js";
import { validateOwnedPart } from "../state-checks.js";
import {
  type Holder,
  holderSchema,
  type VisitorBody,
  validateVisitorBody,
  validateVisitorOrder,
} from "../visitor-body.js";

declare module "../section.js" {
  interface WorldSections {
    visitors: {
      state: "visitors" | "keptPromises";
      thing:
        | "leftOnDeparture"
        | "quietFor"
        | "carriage"
        | "heldBy"
        | "heldFor"
        | "burning"
        | "light";
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    /** Residents who have made their promised return to a visitor. */
    readonly keptPromises?: readonly string[];
    /** Every visitor who joined, in the order of `visitorKey`; absent until the first one does. */
    readonly visitors?: readonly VisitorBody[];
  }
  interface WorldEntity {
    /** Personas this resident has agreed not to speak about. */
    readonly quietFor?: readonly WorldPersonaId[];
    /** Loose after a visitor left. Residents wait for someone to move it. */
    readonly leftOnDeparture?: true;
    /** Who holds it. Only the outermost of what is carried has a holder; what is inside has none. */
    readonly heldBy?: Holder;
    /** A temporary handoff to a resident. Ownership stays unchanged. */
    readonly heldFor?: WorldPersonaId;
    /** First placement and last visitor to carry this thing, including inside another. */
    readonly carriage?: {
      readonly spaceId: SpaceId;
      readonly pose: SemanticPose;
      readonly containerId?: ObjectId;
      readonly residents?: readonly ObjectId[];
      readonly last?: WorldPersonaId;
      readonly witnesses?: readonly string[];
      readonly gift?: true;
    };
    /** It was lit and not put out since. */
    readonly burning?: true;
    readonly light?: z.infer<typeof lightProperties>;
  }
}

const id = z.string().min(1);
const quietFor = z
  .array(id)
  .min(1)
  .refine((ids) => new Set(ids).size === ids.length);
const keptPromises = z
  .array(id)
  .min(1)
  .refine((ids) => ids.every((id, i) => i === 0 || ids[i - 1]! < id));
const carriage = z.strictObject({
  spaceId: id,
  containerId: id.optional(),
  residents: quietFor.optional(),
  last: id.optional(),
  witnesses: z.array(id).optional(),
  gift: z.literal(true).optional(),
  pose: z.strictObject({
    frameId: id,
    frameVersion: z.number().int().positive(),
    coordinates: z.array(z.bigint()),
  }),
});

export const visitorsSection: WorldSection<"visitors"> = {
  id: "visitors",
  state: {
    keptPromises: {
      check: (state) => validateOwnedPart(state.keptPromises, keptPromises.parse),
      decode: (value) => keptPromises.parse(value),
    },
    visitors: {
      order: 100,
      check(state) {
        for (const body of state.visitors!) validateOwnedPart(body, validateVisitorBody);
        validateOwnedPart(state.visitors!, validateVisitorOrder);
      },
    },
  },
  thing: {
    quietFor: {
      check: (thing) => validateOwnedPart(thing.quietFor, quietFor.parse),
      kept: () => true,
    },
    carriage: {
      check: (thing) => validateOwnedPart(thing.carriage, carriage.parse),
      kept: () => true,
    },
    leftOnDeparture: {
      check: (thing) => validateOwnedPart(thing.leftOnDeparture, z.literal(true).parse),
      kept: () => true,
    },
    heldFor: {
      check: (thing) => validateOwnedPart(thing.heldFor, id.parse),
      kept: () => true,
    },
    heldBy: {
      check: (thing) => validateOwnedPart(thing.heldBy, holderSchema.parse),
      kept: () => true,
    },
    light: {
      check: (thing) => validateOwnedPart(thing.light, lightProperties.parse),
      kept: () => true,
    },
    burning: {
      check(thing) {
        if (thing.burning !== true)
          throw new DomainValidationError("entity.burning", "must be true or absent");
      },
      kept: () => true,
    },
  },
};
