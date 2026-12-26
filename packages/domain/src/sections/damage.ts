import { z } from "zod";
import { materialQuantitySchema } from "../components/catalog/index.js";
import { FACT_SIZES } from "../matter.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";

const event = z.string().trim().min(1);
const damage = z
  .strictObject({
    cause: event,
    uses: materialQuantitySchema.optional(),
    fallen: event.optional(),
    step: z.enum(["whole", "marked", "cracked"]).optional(),
    mended: z.literal(true).optional(),
    mass: materialQuantitySchema.refine((value) => value > 0).optional(),
    piece: z
      .strictObject({
        from: event,
        name: z.string().min(1),
        description: z.string().min(1),
        depth: z.int().positive(),
        heap: z.boolean(),
        size: z.enum(FACT_SIZES).optional(),
        secret: z.array(z.enum(["size", "mass", "material", "condition"])).readonly(),
      })
      .readonly()
      .optional(),
  })
  .readonly();

declare module "../section.js" {
  interface WorldSections {
    damage: { thing: "damage" };
  }
}
declare module "../world.js" {
  interface WorldEntity {
    readonly damage?: z.infer<typeof damage>;
  }
}

export const damageSection: WorldSection<"damage"> = {
  id: "damage",
  thing: {
    damage: {
      check: (thing) => validateOwnedPart(thing.damage, damage.parse),
      kept: () => true,
      decode: (value) => damage.parse(value),
    },
  },
};
