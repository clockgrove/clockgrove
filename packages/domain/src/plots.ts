import type { ObjectId } from "@clockgrove/contracts";
import { z } from "zod";
import type { EcologyPolicy } from "./ecology/ecology.js";
import { EnvironmentValidationError } from "./environment/environment.js";
import type { WorldBehaviorPolicy, WorldState } from "./world.js";

const name = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
export const PLOT_USES = ["harvest", "water"] as const;
export type PlotUse = (typeof PLOT_USES)[number];
const sortedUnique = (values: readonly string[]) =>
  values.every((value, index) => index === 0 || values[index - 1]! < value);
const uses = z.array(z.enum(PLOT_USES)).min(1).max(PLOT_USES.length).refine(sortedUnique);
const entry = z.strictObject({ id: name, name, plantId: name, ownerActorId: name });
const policySchema = z.strictObject({
  schemaVersion: z.literal(1),
  wetnessPerWaterUnit: z
    .number()
    .int()
    .positive()
    .refine((value) => Number.isSafeInteger(value)),
  entries: z
    .array(entry)
    .max(64)
    .refine((entries) => new Set(entries.map((plot) => plot.id)).size === entries.length)
    .refine((entries) => new Set(entries.map((plot) => plot.plantId)).size === entries.length),
});
const grant = z.strictObject({ actorId: name, uses });
const stateSchema = z
  .array(
    z.strictObject({
      plotId: name,
      grants: z
        .array(grant)
        .max(64)
        .refine((grants) => sortedUnique(grants.map((value) => value.actorId))),
    }),
  )
  .max(64);

export type PlotDeclaration = z.infer<typeof entry>;
export type PlotsPolicy = z.infer<typeof policySchema>;
export type PlotGrant = Readonly<{ actorId: string; uses: readonly PlotUse[] }>;
export type PlotState = Readonly<{ plotId: string; grants: readonly PlotGrant[] }>;
export interface PlotGrantPayload {
  readonly schemaVersion: 1;
  readonly plotId: string;
  readonly actorId: string;
  readonly granteeActorId: string;
  readonly uses: readonly PlotUse[];
}
export interface PlotWaterPayload {
  readonly schemaVersion: 1;
  readonly plotId: string;
  readonly actorId: string;
  readonly fromObjectId: string;
  readonly quantity: number;
}
export interface PlotHarvestPayload {
  readonly schemaVersion: 1;
  readonly plotId: string;
  readonly actorId: string;
  readonly toObjectId: string;
  readonly quantity: number;
}
export type PlotEventData =
  | Readonly<{
      type: "plot.granted";
      payload: Readonly<{
        plotId: string;
        actorId: ObjectId;
        granteeActorId: ObjectId;
        uses: readonly PlotUse[];
      }>;
    }>
  | Readonly<{
      type: "plot.watered";
      /** `wetness` is the plant's ecology wetness after watering, already capped. */
      payload: Readonly<{
        plotId: string;
        actorId: ObjectId;
        fromObjectId: ObjectId;
        plantId: ObjectId;
        quantity: number;
        wetness: number;
      }>;
    }>;

function validate(schema: z.ZodType, value: unknown, path: string): void {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const at = parsed.error.issues[0]?.path.map(String).join(".");
    throw new EnvironmentValidationError(at ? `${path}.${at}` : path, "invalid plots");
  }
}

/** Validates `policy.plots`; each plot's plant must be a plant of `ecology`. */
export function validatePlots(
  value: unknown,
  ecology: EcologyPolicy | undefined,
): asserts value is PlotsPolicy {
  validate(policySchema, value, "policy.plots");
  for (const [index, plot] of (value as PlotsPolicy).entries.entries())
    if (!ecology?.plants.some((plant) => plant.objectId === plot.plantId))
      throw new EnvironmentValidationError(
        `policy.plots.entries[${index}].plantId`,
        "a plot's plant must be an ecology plant",
      );
}
export function validatePlotState(value: unknown): asserts value is readonly PlotState[] {
  validate(stateSchema, value, "state.plots");
}
/** Genesis: every plot in policy order, with no grants. */
export function initialPlots(policy: PlotsPolicy): readonly PlotState[] {
  return policy.entries.map((plot) => ({ plotId: plot.id, grants: [] }));
}
/**
 * The first path where `state.plots` disagrees with `policy.plots`, else undefined. It never asks
 * the owner to be present: after genesis an owner leaves `entities` only by dying, and lifecycle
 * compaction may then drop it from the lineage too (`plotOwnerDisagreement` checks genesis).
 */
export function plotDisagreement(
  policy: WorldBehaviorPolicy,
  state: WorldState,
): string | undefined {
  const plots = policy.plots;
  if (plots === undefined) return state.plots === undefined ? undefined : "state.plots";
  if (state.plots?.length !== plots.entries.length) return "state.plots";
  for (const [index, plot] of plots.entries.entries()) {
    const cursor = state.plots[index]!;
    if (cursor.plotId !== plot.id) return `state.plots[${index}].plotId`;
    if (cursor.grants.some((value) => value.actorId === plot.ownerActorId))
      return `state.plots[${index}].grants`;
  }
  return undefined;
}
/** Genesis: the first plot whose owner is not an actor (an entity with needs), else undefined. */
export function plotOwnerDisagreement(
  policy: WorldBehaviorPolicy,
  state: WorldState,
): string | undefined {
  for (const [index, plot] of (policy.plots?.entries ?? []).entries())
    if (
      !state.entities.some(
        (entity) => entity.objectId === plot.ownerActorId && entity.needs !== undefined,
      )
    )
      return `policy.plots.entries[${index}].ownerActorId`;
  return undefined;
}
/** Whether `actorId` may `use` the plot: its owner always may, anyone else only by grant. */
export function plotAllows(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  plotId: string,
  actorId: string | undefined,
  use: PlotUse,
): boolean {
  const plot = policy.plots?.entries.find((entry) => entry.id === plotId);
  if (plot === undefined || actorId === undefined) return false;
  if (plot.ownerActorId === actorId) return true;
  return (
    state.plots
      ?.find((entry) => entry.plotId === plotId)
      ?.grants.find((entry) => entry.actorId === actorId)
      ?.uses.includes(use) === true
  );
}

/**
 * One English sentence for a refusal of a `plot.*` check, naming the plot, its owner and what is
 * missing; undefined for any other refusal. `context` names the plot (`plotId`) or, for a transfer
 * out of a plot's plant, the plant (`fromObjectId`). A `plot.permission@1` refusal's path is
 * `uses.<use>`.
 */
export function describePlotRefusal(
  policy: WorldBehaviorPolicy,
  context: Readonly<{ plotId?: string; fromObjectId?: string }>,
  refusal: Readonly<{ path: string; check?: string }>,
): string | undefined {
  if (refusal.check?.startsWith("plot.") !== true) return undefined;
  const plot = policy.plots?.entries.find((entry) =>
    context.plotId === undefined
      ? entry.plantId === context.fromObjectId
      : entry.id === context.plotId,
  );
  if (plot === undefined) return `There is no plot ${context.plotId ?? context.fromObjectId}.`;
  const owned = `Plot ${plot.name} belongs to ${plot.ownerActorId}`;
  switch (refusal.check) {
    case "plot.permission@1":
      return `${owned}, who has not allowed you to ${refusal.path.split(".").at(-1)} it.`;
    case "plot.owner@1":
      return `${owned}; only they may grant its use.`;
    case "plot.reach@1":
      return `${owned}; you must be where it grows to tend it.`;
    case "plot.holder@1":
      return `${owned}; the holder must be yours or carried by you.`;
    case "plot.quantity@1":
      return `${owned}; there is not enough to do that.`;
    default:
      return `${owned}; you cannot tend it now.`;
  }
}
