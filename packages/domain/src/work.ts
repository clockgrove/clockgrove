// package-export: *

import { z } from "zod";
import { activityConditionSchema } from "./activity-condition.js";
import { amountKind, isBuiltInKind } from "./amounts.js";
import { resourceKindSchema } from "./components/catalog/index.js";
import { EnvironmentValidationError } from "./environment/environment.js";
import { keyPath, note, together } from "./faults.js";
import { isIntrinsicAction } from "./intrinsic-action.js";
import { PLOT_USES } from "./plots.js";
import type { WorldBehaviorPolicy, WorldState } from "./world.js";

const name = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const count = z.number().int().nonnegative().refine(Number.isSafeInteger);
const positive = count.refine((value) => value > 0);
const basisPoints = z.number().int().min(0).max(10_000);
/** A duration or a time of day; a signed 64-bit simulation time holds many of them. */
const duration = z
  .bigint()
  .positive()
  .max(1n << 53n);
const timeOfDay = z
  .bigint()
  .nonnegative()
  .max(1n << 53n);
const window = z
  .strictObject({ startMs: timeOfDay, endMs: timeOfDay })
  .refine((value) => value.startMs < value.endMs, { path: ["endMs"] });
const ascending = (values: readonly string[]) =>
  values.every((value, index) => index === 0 || values[index - 1]! < value);
const interests = z
  .strictObject({
    worth: z.record(resourceKindSchema, positive),
    keeps: z.record(resourceKindSchema, count),
    things: z
      .array(z.strictObject({ archetypeId: name, worth: positive, keeps: count }))
      .max(64)
      .refine((items) => ascending(items.map((item) => item.archetypeId)))
      .optional(),
  })
  .refine(
    ({ worth, keeps }) =>
      Object.keys(worth).length === Object.keys(keeps).length &&
      Object.keys(worth).every((key) => Object.hasOwn(keeps, key)),
  );

const common = {
  kind: name.refine((value) => !isIntrinsicAction(value)),
  words: name,
  urgency: basisPoints.min(1),
  hours: z.union([window, z.literal("after-market")]).optional(),
  when: activityConditionSchema.optional(),
};
const plotTarget = { plotId: name.optional() };
/** Parameter bindings for ordinary acts. The pack names the work, including distinct uses of one act. */
const definition = z.discriminatedUnion("act", [
  z.strictObject({
    ...common,
    act: z.enum(["plot.claim", "plot.harvest", "plot.plant", "plot.clear"]),
    ...plotTarget,
  }),
  z.strictObject({
    ...common,
    act: z.literal("plot.water"),
    ...plotTarget,
    below: basisPoints.min(1),
    to: basisPoints.min(1),
    unlessRain: basisPoints,
    dryBonus: basisPoints,
  }),
  z.strictObject({
    ...common,
    act: z.literal("water.draw"),
    sourceObjectId: name.optional(),
    atMost: basisPoints,
    emptyBonus: basisPoints,
  }),
  z.strictObject({
    ...common,
    act: z.literal("resource.transfer"),
    good: resourceKindSchema,
    targetObjectId: name.optional(),
    quantity: positive.optional(),
  }),
  z.strictObject({
    ...common,
    act: z.literal("amount.make"),
    targetObjectId: name,
    recipeId: name,
    fromObjectIds: z
      .array(name)
      .min(1)
      .max(16)
      .refine((ids) => new Set(ids).size === ids.length),
    intoObjectId: name.optional(),
    times: positive,
  }),
  z.strictObject({ ...common, act: z.literal("shop.pay") }),
  z.strictObject({
    ...common,
    act: z.literal("trade.accept"),
    offerUrgency: basisPoints.optional(),
  }),
]);
export type WorkDefinition = z.infer<typeof definition>;

const places = z.array(name).min(1).max(64).refine(ascending);
const residentSchema = z.strictObject({
  actorId: name,
  tasks: z.array(name).min(1).max(64).refine(ascending),
  /** The uses this resident will put to an open plot whose holder asks. */
  helps: z.array(z.enum(PLOT_USES)).min(1).refine(ascending).optional(),
  /** Default destination for transfers. */
  storeObjectId: name.optional(),
  supplyObjectIds: places.optional(),
  sellerObjectIds: places.optional(),
  restObjectId: name.optional(),
  /** This resident's own interests, in place of the policy's. */
  goods: interests.optional(),
});
const policySchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** Weighs a task's need as a meter weight weighs its need. */
  weight: basisPoints.min(1),
  /** The working day, as times of day. */
  hours: window.optional(),
  /** How long one act takes. */
  turnMs: duration,
  /** How long a resident with nothing to do waits before it looks again. */
  restMs: duration,
  /** The farthest floor distance, in spatial units, from which a resident works a thing. */
  reach: positive,
  kinds: z
    .array(definition)
    .min(1)
    .max(64)
    .refine((entries) => ascending(entries.map((entry) => entry.kind))),
  goods: interests.optional(),
  /** When residents look for someone to trade with; absent, they only answer. */
  market: window.optional(),
  residents: z
    .array(residentSchema)
    .max(64)
    .refine((residents) => ascending(residents.map((resident) => resident.actorId))),
});
export type WorkPolicy = z.infer<typeof policySchema>;
export type WorkInterests = z.infer<typeof interests>;
export type WorkResident = WorkPolicy["residents"][number];

/** Validates `policy.utility.work` against the plots, trading and day it works by. */
export function validateWorkPolicy(
  value: unknown,
  policy: WorldBehaviorPolicy,
  /** Sections of the policy refused already: nothing is held to them. */
  unread: ReadonlySet<string> = new Set(),
): void {
  const root = "policy.utility.work";
  together<void>((attempt) => {
    const fail = (at: string, message: string) =>
      note(attempt, new EnvironmentValidationError(at === "" ? root : `${root}.${at}`, message));
    const parsed = policySchema.safeParse(value);
    if (!parsed.success) {
      for (const { path } of parsed.error.issues)
        fail(keyPath(path).replace(/^\./u, ""), "invalid work");
      return;
    }
    const work = parsed.data;
    const checkHours = (span: WorkPolicy["hours"], path: string) => {
      if (!span || unread.has("environment")) return;
      const day = policy.environment?.dayLengthMs;
      if (day === undefined || span.endMs > day)
        fail(path, "hours require a day covering the window");
      if (work.hours && (span.startMs < work.hours.startMs || span.endMs > work.hours.endMs))
        fail(path, "outside the working day");
    };
    checkHours(work.hours, "hours");
    checkHours(work.market, "market");
    if (work.market && !policy.trading) fail("market", "a market needs trading");
    const known = (key: string, path: string) => {
      if (!unread.has("amounts") && !isBuiltInKind(key) && !amountKind(policy, key))
        fail(path, "unknown good");
    };
    for (const key of Object.keys(work.goods?.worth ?? {})) known(key, "goods");
    for (const [index, job] of work.kinds.entries()) {
      const at = `kinds[${index}]`;
      if (job.hours === "after-market") {
        if (!work.market) fail(`${at}.hours`, "after-market requires a market window");
      } else checkHours(job.hours, `${at}.hours`);
      if (
        job.act.startsWith("plot.") &&
        !unread.has("plots") &&
        (!policy.plots ||
          ("plotId" in job &&
            job.plotId !== undefined &&
            !policy.plots.entries.some((p) => p.id === job.plotId)))
      )
        fail(at, "unknown plot");
      if (job.act === "plot.water" && (job.below > job.to || job.urgency + job.dryBonus > 10000))
        fail(at, "invalid watering marks or urgency");
      if (job.act === "water.draw") {
        if (
          !unread.has("plots") &&
          (!policy.plots?.water ||
            (job.sourceObjectId !== undefined &&
              !policy.plots.water.sources.includes(job.sourceObjectId)))
        )
          fail(at, "drawing needs declared water sources");
        if (job.urgency + job.emptyBonus > 10000) fail(at, "invalid drawing urgency");
      }
      if (job.act === "shop.pay" && !policy.shops) fail(at, "buying needs shops");
      if (job.act === "trade.accept" && !policy.trading) fail(at, "trade needs trading");
      if (
        job.act === "amount.make" &&
        !unread.has("amounts") &&
        !policy.amounts?.recipes?.some((r) => r.id === job.recipeId)
      )
        fail(at, "unknown recipe");
      if (job.act === "resource.transfer") known(job.good, `${at}.good`);
    }
    for (const [index, resident] of work.residents.entries()) {
      const at = `residents[${index}]`;
      for (const key of Object.keys(resident.goods?.worth ?? {})) known(key, `${at}.goods`);
      for (const task of resident.tasks) {
        const job = work.kinds.find((entry) => entry.kind === task);
        if (!job) fail(`${at}.tasks`, "unknown work");
        if (
          job?.act === "shop.pay" &&
          policy.shops &&
          !unread.has("shops") &&
          !Object.hasOwn((resident.goods ?? work.goods)?.worth ?? {}, policy.shops.money)
        )
          fail(`${at}.goods`, "a buyer needs interests in the shop currency");
        if (job?.act === "trade.accept" && !resident.goods && !work.goods)
          fail(`${at}.goods`, "a trader needs interests");
        if (job?.act === "resource.transfer" && !job.targetObjectId && !resident.storeObjectId)
          fail(`${at}.storeObjectId`, "a transfer needs a destination");
      }
    }
  });
}

/** Whether routine decisions need installed shop sight and carrying rules. */
export function hasBuyingWork(policy: WorldBehaviorPolicy, resident?: WorkResident): boolean {
  return (
    policy.utility?.work?.kinds.some(
      (job) => job.act === "shop.pay" && (!resident || resident.tasks.includes(job.kind)),
    ) ?? false
  );
}

/** The resident's declaration, or undefined when it has no working day. */
export function workResident(
  policy: WorldBehaviorPolicy,
  actorId: string,
): WorkResident | undefined {
  return policy.utility?.work?.residents.find((entry) => entry.actorId === actorId);
}

/** Check the concrete bindings that are only known at genesis. */
export function workDisagreement(
  policy: WorldBehaviorPolicy,
  state: WorldState,
): string | undefined {
  const work = policy.utility?.work;
  if (!work) return undefined;
  const entity = (id: string) => state.entities.find((entry) => entry.objectId === id);
  for (const [index, job] of work.kinds.entries()) {
    if (job.act !== "amount.make") continue;
    const at = `policy.utility.work.kinds[${index}]`;
    if (!entity(job.targetObjectId)) return `${at}.targetObjectId`;
    if (job.fromObjectIds.some((id) => !entity(id)?.resource)) return `${at}.fromObjectIds`;
    if (job.intoObjectId && !entity(job.intoObjectId)?.resource) return `${at}.intoObjectId`;
  }
  for (const [index, resident] of work.residents.entries()) {
    const at = `policy.utility.work.residents[${index}]`;
    if (!entity(resident.actorId)?.actor) return `${at}.actorId`;
    if (resident.supplyObjectIds?.some((id) => !entity(id)?.resource))
      return `${at}.supplyObjectIds`;
    if (resident.sellerObjectIds?.some((id) => !entity(id))) return `${at}.sellerObjectIds`;
    if (resident.restObjectId && !entity(resident.restObjectId)) return `${at}.restObjectId`;
    for (const job of work.kinds) {
      if (job.act !== "resource.transfer" || !resident.tasks.includes(job.kind)) continue;
      const store = entity(job.targetObjectId ?? resident.storeObjectId!);
      if (
        store?.resource?.kind !== job.good ||
        store.actor !== undefined ||
        state.ecology?.plants.some((plant) => plant.objectId === store.objectId)
      )
        return `${at}.storeObjectId`;
    }
  }
  return undefined;
}

/** Elapsed time when the world has no day. */
export function timeOfDayAt(policy: WorldBehaviorPolicy, time: bigint): bigint {
  const day = policy.environment?.dayLengthMs;
  return day === undefined ? time : time % day;
}
