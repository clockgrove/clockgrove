// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import { z } from "zod";
import { EnvironmentValidationError } from "./environment/environment.js";
import { keyPath, note, refusedBy, together } from "./faults.js";
import { PLOT_USES } from "./plots.js";
import type { WorldBehaviorPolicy, WorldState } from "./world.js";

/** What a resident's day may hold ([work](../docs/work.md)). */
export const WORK_TASKS = Object.freeze([
  "clear",
  "draw",
  "harvest",
  "plant",
  "store",
  "trade",
  "water",
] as const);
export type WorkTask = (typeof WORK_TASKS)[number];

/**
 * The routine actions that are work. Each names what it is done to (a plot's plant, a well, a
 * store), except `trade`, which happens where the resident stands.
 */
export const WORK_ACTION_KINDS = Object.freeze([
  "clear-plot",
  "draw-water",
  "harvest-plot",
  "plant-plot",
  "store-food",
  "trade",
  "water-plot",
] as const);
export type WorkActionKind = (typeof WORK_ACTION_KINDS)[number];

export function isWorkAction(kind: string | undefined): kind is WorkActionKind {
  return (WORK_ACTION_KINDS as readonly (string | undefined)[]).includes(kind);
}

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
const goods = (of: z.ZodType<number>) => z.strictObject({ food: of, water: of });

/** What each unit is worth to a resident, and how much of each it keeps for itself. */
const interests = z.strictObject({ worth: goods(positive), keeps: goods(count) });

const residentSchema = z.strictObject({
  actorId: name,
  tasks: z.array(z.enum(WORK_TASKS)).min(1).refine(ascending),
  /** The uses this resident will put to an open plot whose holder asks. */
  helps: z.array(z.enum(PLOT_USES)).min(1).refine(ascending).optional(),
  /** Where `store` carries the food it holds above its `keeps`. */
  storeObjectId: name.optional(),
  /** This resident's own interests, in place of the policy's. */
  goods: interests.optional(),
});
const policySchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** Weighs a task's need as a meter weight weighs its need. */
  weight: basisPoints.min(1),
  /** The working day, as times of day. */
  hours: window,
  /** How long one act takes. */
  turnMs: duration,
  /** How long a resident with nothing to do waits before it looks again. */
  restMs: duration,
  /** The farthest floor distance, in spatial units, from which a resident works a thing. */
  reach: positive,
  /** A crop drier than `below` is watered up to `to`, unless rain at `unlessRain` or more falls. */
  watering: z
    .strictObject({ below: basisPoints.min(1), to: basisPoints.min(1), unlessRain: basisPoints })
    .refine((value) => value.below <= value.to, { path: ["to"] }),
  goods: interests,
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
    const issues = policySchema.safeParse(value).error?.issues ?? [];
    for (const { path } of issues) fail(keyPath(path).replace(/^\./u, ""), "invalid work");
    const refused = refusedBy(issues);
    const work = value as WorkPolicy;
    if (policy.plots === undefined) fail("", "work needs plots");
    if (!refused("hours")) {
      const day = unread.has("environment") ? undefined : policy.environment?.dayLengthMs;
      if (!unread.has("environment") && day === undefined) fail("hours", "work needs a day cycle");
      if (day !== undefined && work.hours.endMs > day) fail("hours.endMs", "beyond the day");
    }
    if (work.market !== undefined && !refused("market")) {
      if (
        !refused("hours") &&
        (work.market.startMs < work.hours.startMs || work.market.endMs > work.hours.endMs)
      )
        fail("market", "outside the working day");
      if (policy.trading === undefined) fail("market", "a market needs trading");
    }
    for (const [index, resident] of work.residents.entries()) {
      if (refused("residents", index)) continue;
      const at = `residents[${index}]`;
      if (
        resident.tasks.includes("draw") &&
        policy.plots !== undefined &&
        !unread.has("plots") &&
        policy.plots.water === undefined
      )
        fail(`${at}.tasks`, "drawing needs declared water sources");
      if (resident.tasks.includes("trade") && policy.trading === undefined)
        fail(`${at}.tasks`, "trade needs trading");
      if (resident.tasks.includes("store") !== (resident.storeObjectId !== undefined))
        fail(`${at}.storeObjectId`, "a store goes with the store task");
    }
  });
}

/** The resident's declaration, or undefined when it has no working day. */
export function workResident(
  policy: WorldBehaviorPolicy,
  actorId: string,
): WorkResident | undefined {
  return policy.utility?.work?.residents.find((entry) => entry.actorId === actorId);
}

/** Genesis: the first resident that is no actor, or whose store is no food holder of its own. */
export function workDisagreement(
  policy: WorldBehaviorPolicy,
  state: WorldState,
): string | undefined {
  const entity = (id: string | undefined) => state.entities.find((entry) => entry.objectId === id);
  for (const [index, resident] of (policy.utility?.work?.residents ?? []).entries()) {
    const at = `policy.utility.work.residents[${index}]`;
    if (entity(resident.actorId)?.actor === undefined) return `${at}.actorId`;
    if (resident.storeObjectId === undefined) continue;
    const store = entity(resident.storeObjectId);
    if (
      store?.resource?.kind !== "food" ||
      store.actor !== undefined ||
      state.ecology?.plants.some((plant) => plant.objectId === store.objectId) === true
    )
      return `${at}.storeObjectId`;
  }
  return undefined;
}

/** The time of day at `time`. */
export function timeOfDayAt(policy: WorldBehaviorPolicy, time: bigint): bigint {
  return time % policy.environment!.dayLengthMs!;
}

export interface WorkAction {
  readonly kind: WorkActionKind;
  readonly targetObjectId?: ObjectId;
}
