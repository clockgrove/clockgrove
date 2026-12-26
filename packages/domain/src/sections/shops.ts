import { z } from "zod";
import { amountKind } from "../amounts.js";
import { materialQuantitySchema, resourceKindSchema } from "../components/catalog/index.js";
import { EnvironmentValidationError } from "../environment/environment.js";
import type { WorldSection } from "../section.js";

// Same id and catalog bounds as amounts, keeping a scan of posted stock small.
const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const listing = z
  .strictObject({
    actorId: id,
    stockId: id,
    unitPrice: materialQuantitySchema.refine((price) => price > 0),
  })
  .readonly();
const shops = z
  .strictObject({
    schemaVersion: z.literal(1),
    money: resourceKindSchema,
    listings: z.array(listing).max(64).readonly(),
  })
  .readonly();

declare module "../section.js" {
  interface WorldSections {
    shops: { policy: "shops" };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** Currency and the resident's starting terms ([shops](../../docs/shops.md)). */
    readonly shops?: z.infer<typeof shops>;
  }
}

export const shopsSection: WorldSection<"shops"> = {
  id: "shops",
  policy: {
    shops: {
      decode: (value) => value as z.infer<typeof shops>,
      check(policy) {
        const result = shops.safeParse(policy.shops);
        if (!result.success) {
          const issue = result.error.issues[0]!;
          throw new EnvironmentValidationError(
            ["policy.shops", ...issue.path].join("."),
            issue.message,
          );
        }
        if (!amountKind(policy, result.data.money)?.splits)
          throw new EnvironmentValidationError(
            "policy.shops.money",
            "expected a declared amount that splits",
          );
        const stock = new Set<string>();
        const sellers = new Set(result.data.listings.map((entry) => entry.actorId));
        for (const [index, entry] of result.data.listings.entries()) {
          if (stock.has(entry.stockId) || sellers.has(entry.stockId))
            throw new EnvironmentValidationError(
              `policy.shops.listings.${index}.stockId`,
              "expected distinct stock separate from sellers",
            );
          stock.add(entry.stockId);
        }
      },
    },
  },
};
