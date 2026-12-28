import type { ObjectId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import { amountKind, changeAmounts } from "../amounts.js";
import { materialQuantitySchema, resourceKindSchema } from "../components/catalog/index.js";
import { EnvironmentValidationError } from "../environment/environment.js";
import type { ContainmentEventData } from "../events/containment-events.js";
import { declare } from "../events/declaration.js";
import { livesKept } from "../lifecycle/lifecycle.js";
import { isOwnershipPass, type OwnershipPass } from "../ownership.js";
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
    dissent: z.strictObject({ actorId: id, reason: id }).readonly().optional(),
  })
  .readonly();
const listing = z
  .strictObject({
    actorId: id,
    stockId: id,
    unitPrice: positive,
    pricing: pricing.optional(),
    tillId: id.optional(),
  })
  .readonly();
// The same bound on player and resident listings keeps both lookups small.
// package-export
export const MAX_STALLS = 64;
const revisions = z
  .array(
    z
      .strictObject({
        stockId: id,
        revision: z.string().regex(/^(0|[1-9][0-9]*)$/),
      })
      .readonly(),
  )
  .min(1)
  .max(MAX_STALLS)
  .refine((rows) => new Set(rows.map((row) => row.stockId)).size === rows.length)
  .readonly();

const changed = z.strictObject({ action: z.literal("quotes-changed"), revisions });

// package-export
export function quoteChangesOf(payload: unknown) {
  if (
    typeof payload !== "object" ||
    !payload ||
    !("action" in payload) ||
    payload.action !== "quotes-changed"
  )
    return;
  const parsed = changed.safeParse(payload);
  if (!parsed.success)
    throw new DomainValidationError("visitor.holding", "invalid quote revisions");
  return parsed.data.revisions;
}

const stall = z
  .strictObject({
    personaId: id,
    spaceId: id,
    stockId: id,
    tillId: id,
    kind: resourceKindSchema,
    money: resourceKindSchema,
    unitPrice: positive,
  })
  .refine((row) => row.stockId !== row.tillId && row.kind !== row.money)
  .readonly();
const stalls = z
  .array(stall)
  .min(1)
  .max(MAX_STALLS)
  .refine(
    (rows) =>
      new Set(rows.map((row) => row.personaId)).size === rows.length &&
      new Set(rows.map((row) => row.stockId)).size === rows.length,
  );
const payment = {
  personaId: id,
  actorId: id,
  spaceId: id,
  purseId: id,
  tillId: id,
  money: resourceKindSchema,
  unitPrice: positive,
};
const receipt = z.custom<OwnershipPass>(isOwnershipPass).optional();
const exchange = {
  receipt,
  ...payment,
  goodsId: id,
  residentGoodsId: id,
  kind: resourceKindSchema,
};
const sale = z
  .strictObject({
    actorId: id,
    side: z.enum(["bought", "sold", "saw"]),
    quantity: positive.optional(),
    kind: resourceKindSchema,
    money: resourceKindSchema,
    unitPrice: positive,
  })
  .readonly();
const sales = z
  .array(sale)
  .min(1)
  // One per resident, including witnesses who need no listing.
  .refine((rows) => new Set(rows.map((row) => row.actorId)).size === rows.length);
const stallFact = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("shop-buy"), ...exchange }),
  z.strictObject({ action: z.enum(["shop-sell", "shop-work"]), ...exchange, offerId: id }),
  z.strictObject({ action: z.literal("shop-service"), ...payment, receipt, offerId: id }),
  z.strictObject({ action: z.literal("shop-rent"), ...payment, offerId: id }),
  z.strictObject({ action: z.literal("stall-post"), stall }),
  z.strictObject({ action: z.literal("stall-withdraw"), personaId: id }),
  z.strictObject({
    action: z.literal("stall-buy"),
    receipt,
    stall,
    buyerId: id,
    purseId: id,
    receiveId: id,
  }),
]);
// package-export
export type StallFact = z.infer<typeof stallFact>;
// package-export
export function parseStallFact(value: unknown): StallFact | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("action" in value) ||
    typeof value.action !== "string" ||
    (!value.action.startsWith("stall-") && !value.action.startsWith("shop-"))
  )
    return undefined;
  return stallFact.safeParse(value).data;
}

const paymentTerms = {
  id,
  name: id,
  actorId: id,
  tillId: id,
  amount: positive,
};
const playerOffer = z
  .union([
    z.strictObject({
      ...paymentTerms,
      purpose: z.literal("wages"),
      service: z.enum(["mend", "plot-water"]),
      targetId: id,
    }),
    z.strictObject({ ...paymentTerms, purpose: z.literal("rent") }),
    z.strictObject({ ...paymentTerms, purpose: z.enum(["purchase", "wages"]), receiveId: id }),
  ])
  .readonly();

const shops = z
  .strictObject({
    schemaVersion: z.literal(1),
    money: resourceKindSchema,
    listings: z.array(listing).max(MAX_STALLS).readonly(),
    playerOffers: z.array(playerOffer).max(MAX_STALLS).readonly().optional(),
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
    } & (
      | { purpose: "sale"; goods: Transfer; unitPrice: number; witnesses?: readonly ObjectId[] }
      | { purpose: "wages" | "rent" }
    )
  >;
}>;

declare module "../section.js" {
  interface WorldSections {
    shops: { state: "stalls" | "saleStories" | "quoteRevisions"; policy: "shops"; events: Payment };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly quoteRevisions?: z.infer<typeof revisions>;
    readonly saleStories?: readonly z.infer<typeof sale>[];
    readonly stalls?: readonly z.infer<typeof stall>[];
  }
  interface WorldBehaviorPolicy {
    /** Currency and the resident's starting terms ([shops](../../docs/shops.md)). */
    readonly shops?: z.infer<typeof shops>;
  }
}

export const shopsSection: WorldSection<"shops"> = {
  id: "shops",
  state: {
    quoteRevisions: {
      order: 92,
      check({ quoteRevisions, revision }) {
        if (
          quoteRevisions !== undefined &&
          (!revisions.safeParse(quoteRevisions).success ||
            quoteRevisions.some((row) => BigInt(row.revision) > revision))
        )
          throw new DomainValidationError("state.quoteRevisions", "invalid quote revisions");
      },
    },
    saleStories: {
      order: 91,
      check(state) {
        const { saleStories } = state;
        if (
          saleStories !== undefined &&
          (saleStories.length > livesKept(state) || !sales.safeParse(saleStories).success)
        )
          throw new DomainValidationError("state.saleStories", "invalid resident sale");
      },
    },
    stalls: {
      order: 90,
      ends: true,
      check({ stalls: rows }) {
        if (rows !== undefined && !stalls.safeParse(rows).success)
          throw new DomainValidationError("state.stalls", "invalid posted stock");
      },
    },
  },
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
    if (p.purpose !== "sale") return paid;
    const participants = [p.actorId, p.payeeId, ...(p.witnesses ?? [])];
    const audience = new Set<string>(participants);
    if (audience.size !== participants.length)
      throw new DomainValidationError("event.payload.witnesses", "duplicate sale observer");
    const stories = participants.map(
      (actorId): z.infer<typeof sale> => ({
        actorId,
        kind: p.goods.kind,
        money: p.money.kind,
        unitPrice: p.unitPrice,
        quantity: p.goods.quantity,
        side: actorId === p.actorId ? "bought" : actorId === p.payeeId ? "sold" : "saw",
      }),
    );
    return {
      ...changeAmounts(paid, { type: "resource.transferred", payload: p.goods }),
      saleStories: [
        ...(paid.saleStories ?? []).filter((row) => !audience.has(row.actorId)),
        ...stories,
      ],
    };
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
        const services = new Set<string>();
        const offerIds = new Set<string>();
        for (const [index, offer] of result.data.playerOffers?.entries() ?? []) {
          if (offerIds.has(offer.id))
            throw new EnvironmentValidationError(
              `policy.shops.playerOffers.${index}.id`,
              "expected a unique player offer",
            );
          offerIds.add(offer.id);
          if ("service" in offer) {
            const job = `${offer.service}:${offer.targetId}`;
            if (services.has(job))
              throw new EnvironmentValidationError(
                `policy.shops.playerOffers.${index}.targetId`,
                "expected one wage per service and target",
              );
            services.add(job);
          }
        }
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
