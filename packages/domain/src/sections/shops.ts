import type { ObjectId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import { amountKind, changeAmounts } from "../amounts.js";
import { materialQuantitySchema, resourceKindSchema } from "../components/catalog/index.js";
import { EnvironmentValidationError } from "../environment/environment.js";
import type { ContainmentEventData } from "../events/containment-events.js";
import { declare } from "../events/declaration.js";
import type { WorldSection } from "../section.js";

// Same id and catalog bounds as amounts, keeping a scan of posted stock small.
const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const positive = materialQuantitySchema.refine((price) => price > 0);
const pricing = z
  .strictObject({
    inputId: id,
    lowAt: materialQuantitySchema,
    replacementCost: positive,
    beliefRef: id.refine((ref) => ref.startsWith("scripted:")),
    premium: positive,
    reason: id,
  })
  .readonly();
const listing = z
  .strictObject({
    actorId: id,
    stockId: id,
    unitPrice: positive,
    pricing: pricing.optional(),
  })
  .readonly();
const shops = z
  .strictObject({
    schemaVersion: z.literal(1),
    money: resourceKindSchema,
    listings: z.array(listing).max(64).readonly(),
  })
  .readonly();

type Transfer = Extract<ContainmentEventData, { type: "resource.transferred" }>["payload"];
type Payment = Readonly<{
  type: "shop.paid";
  payload: Readonly<
    {
      actorId: ObjectId;
      payeeId: ObjectId;
      money: Transfer;
    } & ({ purpose: "sale"; goods: Transfer; unitPrice: number } | { purpose: "wages" | "rent" })
  >;
}>;

declare module "../section.js" {
  interface WorldSections {
    shops: { policy: "shops"; events: Payment };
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
  events: {
    "shop.paid": {
      ...declare(1, ["payload", "actorId"], ["payload", "payeeId"], null),
      feed: "resource",
    },
  },
  reduce: (_state, event, advanced) => {
    const p = event.payload;
    if (
      event.attribution.effectiveActorId !== p.actorId ||
      p.actorId === p.payeeId ||
      (p.purpose === "sale" &&
        (p.goods.kind === p.money.kind ||
          !Number.isSafeInteger(p.unitPrice) ||
          p.unitPrice < 1 ||
          p.goods.quantity * p.unitPrice !== p.money.quantity))
    )
      throw new DomainValidationError("event.payload", "invalid payment");
    const paid = changeAmounts(advanced, { type: "resource.transferred", payload: p.money });
    return p.purpose === "sale"
      ? changeAmounts(paid, { type: "resource.transferred", payload: p.goods })
      : paid;
  },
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
          if (
            entry.pricing &&
            !Number.isSafeInteger(
              entry.unitPrice + entry.pricing.replacementCost + entry.pricing.premium,
            )
          )
            throw new EnvironmentValidationError(
              `policy.shops.listings.${index}.pricing`,
              "price exceeds safe units",
            );
          stock.add(entry.stockId);
        }
      },
    },
  },
};
