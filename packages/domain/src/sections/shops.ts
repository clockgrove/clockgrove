import type { ObjectId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import { amountKind, amountsRead, changeAmounts } from "../amounts.js";
import { materialQuantitySchema, resourceKindSchema } from "../components/catalog/index.js";
import { EnvironmentValidationError } from "../environment/environment.js";
import type { ContainmentEventData } from "../events/containment-events.js";
import { declare } from "../events/declaration.js";
import { note, refusedBy, together } from "../faults.js";
import { livesKept } from "../lifecycle/lifecycle.js";
import { chargeSchema, recordLimitUse, usageSchema } from "../limits.js";
import { isOwnershipPass, type OwnershipPass } from "../ownership.js";
import type { WorldSection } from "../section.js";

// Same id and catalog bounds as amounts, keeping a scan of posted stock small.
const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const positive = materialQuantitySchema.refine((price) => price > 0);
const bySetting = z
  .strictObject({
    settingId: id,
    amounts: z.record(id, positive).readonly(),
  })
  .readonly()
  .optional();
const stallFee = z
  .strictObject({
    tillId: id,
    amount: positive,
    bySetting,
    durationMs: positive.optional(),
    warnMs: positive.optional(),
  })
  .refine(
    ({ durationMs, warnMs }) =>
      durationMs === undefined ? warnMs === undefined : warnMs !== undefined && warnMs < durationMs,
    "a timed fee needs a warning shorter than the paid period",
  )
  .readonly();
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
const limit = { units: positive, durationMs: positive };
const listing = z
  .strictObject({
    actorId: id,
    stockId: id,
    unitPrice: positive,
    equalTerms: z.literal(true).optional(),
    bySetting,
    limit: z
      .strictObject({ ...limit, group: id.optional() })
      .readonly()
      .optional(),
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
    until: z
      .string()
      .regex(/^[1-9][0-9]*$/)
      .optional(),
    limit: positive.optional(),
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
  charge: chargeSchema.optional(),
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
  z.strictObject({
    action: z.literal("stall-post"),
    stall,
    payment: z.strictObject({ purseId: id, tillId: id, amount: positive }).optional(),
  }),
  z.strictObject({ action: z.literal("stall-withdraw"), personaId: id }),
  z.strictObject({
    action: z.literal("stall-buy"),
    receipt,
    stall,
    charge: chargeSchema.optional(),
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

const work = z.discriminatedUnion("is", [
  z.strictObject({ is: z.literal("acted"), act: id, thing: id.optional() }),
  z.strictObject({ is: z.literal("dropped"), thing: id, space: id.optional() }),
  z.strictObject({ is: z.literal("thing-in"), thing: id, space: id }),
  z.strictObject({ is: z.literal("thing-inside"), thing: id, container: id }),
  z.strictObject({
    is: z.literal("thing-state"),
    thing: id,
    state: z.enum(["broken", "opened", "consumed", "burning", "gone"]),
  }),
  z
    .strictObject({
      is: z.literal("amount"),
      thing: id,
      atLeast: materialQuantitySchema.optional(),
      atMost: materialQuantitySchema.optional(),
    })
    .refine(
      ({ atLeast, atMost }) =>
        (atLeast !== undefined || atMost !== undefined) &&
        (atLeast ?? 0) <= (atMost ?? Number.MAX_SAFE_INTEGER),
    ),
  z.strictObject({ is: z.literal("player-in"), space: id }),
  z.strictObject({ is: z.literal("player-holds"), thing: id }),
]);
type WorkCondition =
  | z.infer<typeof work>
  | { readonly is: "all" | "any"; readonly of: readonly WorkCondition[] }
  | { readonly is: "not"; readonly of: WorkCondition };
const condition: z.ZodType<WorkCondition> = z.lazy(() =>
  z.union([
    work,
    z.strictObject({ is: z.enum(["all", "any"]), of: z.array(condition).min(1).max(MAX_STALLS) }),
    z.strictObject({ is: z.literal("not"), of: condition }),
  ]),
);
// Bound the whole tree by the same scan budget as the offers before descending into pack data.
const boundedWork = z
  .unknown()
  .refine((root) => {
    const todo = [root];
    for (let left = MAX_STALLS; todo.length; left--) {
      if (!left) return false;
      const node = todo.pop();
      if (node && typeof node === "object" && "of" in node) {
        const parts = Array.isArray(node.of) ? node.of : [node.of];
        if (parts.length >= left) return false;
        todo.push(...parts);
      }
    }
    return true;
  }, "expected a bounded wage condition")
  .pipe(condition);

const paymentTerms = {
  id,
  name: id,
  actorId: id,
  tillId: id,
  amount: positive,
  bySetting,
};
const playerOffer = z
  .union([
    z.strictObject({
      ...paymentTerms,
      purpose: z.literal("wages"),
      when: boundedWork,
    }),
    z.strictObject({ ...paymentTerms, purpose: z.literal("rent") }),
    z.strictObject({
      ...paymentTerms,
      purpose: z.literal("purchase"),
      equalTerms: z.literal(true).optional(),
      receiveId: id,
      limit: z.strictObject(limit).readonly().optional(),
    }),
    z.strictObject({ ...paymentTerms, purpose: z.literal("wages"), receiveId: id }),
  ])
  .readonly();

const from = z.int().min(0).max(10000);
const adjustment = z.int().optional();
const band = z
  .union([
    z.strictObject({ from, refuse: z.literal(true) }),
    z.strictObject({
      from,
      price: adjustment,
      purchase: adjustment,
      wages: adjustment,
      rent: adjustment,
    }),
  ])
  .readonly();

const shops = z
  .strictObject({
    schemaVersion: z.literal(1),
    money: resourceKindSchema,
    trustTerms: z
      .array(band)
      .max(MAX_STALLS)
      .refine(
        (rows) => rows.every((row, i) => !i || row.from > rows[i - 1]!.from),
        "expected increasing trust thresholds",
      )
      .readonly()
      .optional(),
    listings: z.array(listing).max(MAX_STALLS).readonly(),
    stallLimits: z
      .array(z.strictObject({ kind: resourceKindSchema, ...limit }).readonly())
      .max(MAX_STALLS)
      .refine((rows) => new Set(rows.map((r) => r.kind)).size === rows.length)
      .readonly()
      .optional(),
    stallFees: z.array(stallFee).max(MAX_STALLS).readonly().optional(),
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
      | {
          purpose: "sale";
          goods: Transfer;
          charge?: z.infer<typeof chargeSchema>;
          unitPrice: number;
          stallOwnerId?: string;
          witnesses?: readonly ObjectId[];
        }
      | { purpose: "wages" | "rent" }
    )
  >;
}>;

declare module "../section.js" {
  interface WorldSections {
    shops: {
      state: "limitUsage" | "stalls" | "saleStories" | "quoteRevisions";
      policy: "shops";
      events: Payment;
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly limitUsage?: z.infer<typeof usageSchema>;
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
    limitUsage: {
      order: 93,
      ends: true,
      check({ limitUsage }) {
        if (limitUsage !== undefined && !usageSchema.safeParse(limitUsage).success)
          throw new DomainValidationError("state.limitUsage", "invalid usage");
      },
    },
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
    let settled = changeAmounts(paid, { type: "resource.transferred", payload: p.goods });
    if (p.charge)
      settled = recordLimitUse(settled, { actorId: p.actorId }, p.charge, p.goods.quantity);
    if (p.stallOwnerId !== undefined) {
      const stall = paid.stalls?.find((row) => row.stockId === p.goods.fromObjectId);
      if (
        !stall ||
        (stall.until && BigInt(stall.until) <= advanced.simulationTime) ||
        stall.personaId !== p.stallOwnerId ||
        p.payeeId !== stall.personaId ||
        stall.tillId !== p.money.toObjectId ||
        stall.unitPrice !== p.unitPrice ||
        stall.money !== p.money.kind ||
        stall.kind !== p.goods.kind ||
        p.goods.quantity !== 1
      )
        throw new DomainValidationError("event.payload", "no matching stall");
      if (!settled.entities.find((row) => row.objectId === stall.stockId)?.resource?.quantity) {
        const { stalls, ...rest } = settled;
        const remaining = stalls?.filter(
          (row) =>
            row.stockId !== stall.stockId &&
            (!row.until || BigInt(row.until) > advanced.simulationTime),
        );
        settled = remaining?.length ? { ...rest, stalls: remaining } : rest;
        if (stall.until && settled.visitors)
          settled = {
            ...settled,
            visitors: settled.visitors.map((body) =>
              body.personaId === stall.personaId && body.stallTerm
                ? { ...body, stallTerm: { ...body.stallTerm, posted: false } }
                : body,
            ),
          };
      }
    }
    const participants = [
      p.actorId,
      ...(p.stallOwnerId ? [] : [p.payeeId]),
      ...(p.witnesses ?? []),
    ];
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
      ...settled,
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
        together<void>((attempt) => {
          const issues = shops.safeParse(policy.shops).error?.issues ?? [];
          const bad = (path: string, message: string) =>
            note(attempt, new EnvironmentValidationError(`policy.shops${path}`, message));
          for (const { path, message } of issues) bad(["", ...path.map(String)].join("."), message);
          const refused = refusedBy(issues);
          const { money, playerOffers = [], listings } = policy.shops!;
          if (!refused("money") && !amountKind(policy, money)?.splits && amountsRead(policy))
            bad(".money", "expected a declared amount that splits");
          const highest = (purpose: "price" | "purchase" | "wages" | "rent") =>
            refused("trustTerms")
              ? 0
              : Math.max(
                  0,
                  ...(policy.shops!.trustTerms ?? []).map((row) =>
                    "refuse" in row ? 0 : (row[purpose] ?? 0),
                  ),
                );
          const services = new Set<string>();
          const offerIds = new Set<string>();
          for (const [index, offer] of playerOffers.entries()) {
            if (refused("playerOffers", index)) continue;
            if (offerIds.has(offer.id))
              bad(`.playerOffers.${index}.id`, "expected a unique player offer");
            offerIds.add(offer.id);
            if (
              !("equalTerms" in offer && offer.equalTerms) &&
              !Number.isSafeInteger(
                Math.max(offer.amount, ...Object.values(offer.bySetting?.amounts ?? {})) +
                  highest(offer.purpose),
              )
            )
              bad(`.playerOffers.${index}.amount`, "amount exceeds safe units");
            if (!("when" in offer)) continue;
            const job = JSON.stringify([offer.actorId, offer.when]);
            if (services.has(job))
              bad(`.playerOffers.${index}.when`, "expected one wage per resident and condition");
            services.add(job);
          }
          const groups = new Map<string, { units: number; durationMs: number }>();
          const stock = new Set<string>();
          const sellers = new Set(listings.map((entry) => entry.actorId));
          for (const [index, entry] of listings.entries()) {
            if (refused("listings", index)) continue;
            if (entry.limit?.group) {
              const { group, units, durationMs } = entry.limit;
              const prior = groups.get(group);
              if (prior && (prior.units !== units || prior.durationMs !== durationMs))
                bad(`.listings.${index}.limit`, "shared limits must agree");
              groups.set(group, entry.limit);
            }
            if (stock.has(entry.stockId) || sellers.has(entry.stockId))
              bad(`.listings.${index}.stockId`, "expected distinct stock separate from sellers");
            if (
              !Number.isSafeInteger(
                Math.max(entry.unitPrice, ...Object.values(entry.bySetting?.amounts ?? {})) +
                  (entry.pricing?.replacementCost ?? 0) +
                  (entry.pricing?.premium ?? 0) +
                  (entry.equalTerms ? 0 : highest("price")),
              )
            )
              bad(`.listings.${index}.pricing`, "price exceeds safe units");
            stock.add(entry.stockId);
          }
        });
      },
    },
  },
};
