// package-export: *

import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import { z } from "zod";
import { isBuiltInKind } from "./amounts.js";
import {
  type ClaimLapsedPayload,
  type ClaimTerm,
  claimRuleSchema,
  claimTerm,
  endedClaims,
  tendedClaims,
  type WorldClaim,
} from "./claims.js";
import type { EcologyEventData, EcologyPolicy } from "./ecology/ecology.js";
import { findEntity, withEntities } from "./entity-list.js";
import { EnvironmentValidationError } from "./environment/environment.js";
import { note, refuse, refusedBy, together } from "./faults.js";
import type { WorldBehaviorPolicy, WorldState } from "./world.js";

const name = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
export const PLOT_USES = ["clear", "harvest", "plant", "water"] as const;
export type PlotUse = (typeof PLOT_USES)[number];
/** The most helpers one open plot may have. */
export const PLOT_MAX_HELPERS = 64;
/** The acts a pack may count as tending a plot, by its holder or anyone they allow. */
export const PLOT_TENDING = ["allow", "clear", "fill", "harvest", "plant", "water"] as const;
export type PlotTending = (typeof PLOT_TENDING)[number];
const count = z
  .number()
  .int()
  .positive()
  .refine((value) => Number.isSafeInteger(value));
const sortedUnique = (values: readonly string[]) =>
  values.every((value, index) => index === 0 || values[index - 1]! < value);
const uses = z.array(z.enum(PLOT_USES)).min(1).max(PLOT_USES.length).refine(sortedUnique);
const entry = z.strictObject({
  id: name,
  name,
  plantId: name,
  ownerActorId: name.optional(),
  waterObjectId: name.optional(),
  foodObjectId: name.optional(),
  /** Seed added to the plot's store per unit of food harvested from it. */
  seedsPerFood: count.optional(),
  /** The plot's seed store at genesis. */
  seeds: count.optional(),
});
const water = z.strictObject({
  /** The farthest floor distance, in spatial units, an actor may stand from a source to draw. */
  reach: count,
  sources: z
    .array(name)
    .min(1)
    .max(64)
    .refine((ids) => new Set(ids).size === ids.length),
  vessels: z
    .array(z.strictObject({ objectId: name, capacity: count }))
    .min(1)
    .max(64)
    .refine((vessels) => new Set(vessels.map((vessel) => vessel.objectId)).size === vessels.length),
});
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
    .refine((entries) => new Set(entries.map((plot) => plot.plantId)).size === entries.length)
    // Each open plot has its own can and basket, never another plot's plant or holder.
    .refine((entries) => {
      const ids = entries.flatMap((plot) =>
        [plot.plantId, plot.waterObjectId, plot.foodObjectId].filter((id) => id !== undefined),
      );
      return new Set(ids).size === ids.length;
    }),
  water: water
    .refine((value) => !value.vessels.some((vessel) => value.sources.includes(vessel.objectId)), {
      path: ["vessels"],
    })
    .optional(),
  /** What becomes of a crop when a claim ends, and when an untended claim lapses. */
  claims: claimRuleSchema(["stays", "restarts"], PLOT_TENDING).optional(),
});
const grant = z.strictObject({ actorId: name, uses });
const helper = z.strictObject({ personaId: name, uses });
const stateSchema = z
  .array(
    z
      .strictObject({
        plotId: name,
        lastCropAct: z.strictObject({ actorId: name, act: z.enum(PLOT_USES) }).optional(),
        grants: z
          .array(grant)
          .max(64)
          .refine((grants) => sortedUnique(grants.map((value) => value.actorId))),
        holderPersonaId: name.optional(),
        /** The actor that claimed the plot. */
        holderActorId: name.optional(),
        /** The declared owner's claim has ended. */
        vacated: z.literal(true).optional(),
        /** Canonical form: absent when the store is empty. */
        seeds: count.optional(),
        /** Cleared and not yet planted again. */
        fallow: z.literal(true).optional(),
        // Canonical form: the key is absent when no one helps.
        helpers: z
          .array(helper)
          .min(1)
          .max(PLOT_MAX_HELPERS)
          .refine((helpers) => sortedUnique(helpers.map((value) => value.personaId)))
          .optional(),
      })
      .refine(
        (plot) =>
          plot.helpers === undefined ||
          (plot.holderPersonaId !== undefined &&
            plot.helpers.every((value) => value.personaId !== plot.holderPersonaId)),
        { path: ["helpers"] },
      )
      .refine((plot) => plot.holderPersonaId === undefined || plot.holderActorId === undefined, {
        path: ["holderActorId"],
      }),
  )
  .max(64);

export type PlotDeclaration = z.infer<typeof entry>;
export type PlotsPolicy = z.infer<typeof policySchema>;
export type PlotGrant = Readonly<{ actorId: string; uses: readonly PlotUse[] }>;
export type PlotHelper = Readonly<{ personaId: string; uses: readonly PlotUse[] }>;
/** `holderPersonaId` and `helpers` appear only on open plots; `helpers` is absent when empty. */
export type PlotState = Readonly<{
  plotId: string;
  grants: readonly PlotGrant[];
  lastCropAct?: Readonly<{ actorId: string; act: PlotUse }>;
  holderPersonaId?: string;
  /** The actor that claimed the plot; an owned plot's declared owner is not repeated here. */
  holderActorId?: string;
  /** Present on an owned plot once its declared owner gave it up or let it lapse. */
  vacated?: true;
  helpers?: readonly PlotHelper[];
  /** The plot's seed store; absent when empty. */
  seeds?: number;
  /** Present when the plot was cleared and not yet planted again. */
  fallow?: true;
}>;
export type PlotWaterPolicy = NonNullable<PlotsPolicy["water"]>;
export type PlotStanding = "stays" | "restarts";
type GrowthIntegration = Extract<EcologyEventData, { type: "growth.integrated" }>["payload"];
/**
 * A visitor's decided plot action ([plots](../docs/plots.md#open-plots-and-visitors)). `personaId`
 * is the acting visitor persona; no fact names an actor.
 */
export type VisitorPlotFact = VisitorPlotAct &
  /** Present when the act counts as tending under the pack's lapse rule. */
  Readonly<{ term?: ClaimTerm }>;
type VisitorPlotAct =
  | Readonly<{ action: "plot-claim"; personaId: string; plotId: string }>
  | Readonly<{
      action: "plot-release";
      personaId: string;
      plotId: string;
      plantId: string;
      standing: PlotStanding;
      /** The growth integration a restart settles first; null when settled or when it stays. */
      growth: GrowthIntegration | null;
      /** `endPlotClaim`. */
      offersStand?: true;
    }>
  | Readonly<{
      action: "plot-allow";
      personaId: string;
      plotId: string;
      helperPersonaId: string;
      /** Empty revokes the helper. */
      uses: readonly PlotUse[];
    }>
  | Readonly<{
      action: "plot-allow";
      personaId: string;
      plotId: string;
      /** The grower asked to help, whose grant this sets; empty `uses` ends it. */
      helperActorId: string;
      uses: readonly PlotUse[];
    }>
  | Readonly<{
      action: "plot-water";
      personaId: string;
      plotId: string;
      plantId: string;
      fromObjectId: string;
      quantity: number;
      /** The plant's wetness after watering, already capped. */
      wetness: number;
      /** The growth integration to the decision instant, or null when already settled. */
      growth: GrowthIntegration | null;
    }>
  | Readonly<{
      action: "plot-harvest";
      personaId: string;
      plotId: string;
      plantId: string;
      toObjectId: string;
      quantity: number;
      /** The seed added to the plot's store; absent when the plot yields none. */
      seeds?: number;
    }>
  | Readonly<{
      action: "plot-fill";
      personaId: string;
      plotId: string;
      fromObjectId: string;
      /** The plot's can. */
      toObjectId: string;
      quantity: number;
    }>
  | Readonly<{
      action: "plot-clear" | "plot-plant";
      personaId: string;
      plotId: string;
      plantId: string;
      /** The growth integration to the decision instant, or null when already settled. */
      growth: GrowthIntegration | null;
    }>;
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
export interface PlotClearPayload {
  readonly schemaVersion: 1;
  readonly plotId: string;
  readonly actorId: string;
}
export type PlotPlantPayload = PlotClearPayload;
export type PlotClaimPayload = PlotClearPayload;
export type PlotReleasePayload = PlotClearPayload;
export interface WaterDrawPayload {
  readonly schemaVersion: 1;
  readonly actorId: string;
  readonly sourceObjectId: string;
  readonly vesselObjectId: string;
}
export type PlotEventData =
  | Readonly<{ type: "claim.lapsed"; payload: ClaimLapsedPayload }>
  | Readonly<{
      type: "claim.tended";
      /** An actor's act that counts as tending, journaled after the act itself. */
      payload: Readonly<{ plotId: string; actorId: ObjectId; act: "claim" | PlotTending }> &
        ClaimTerm;
    }>
  | Readonly<{
      type: "plot.claimed";
      payload: Readonly<{ plotId: string; actorId: ObjectId; objectId: ObjectId }>;
    }>
  | Readonly<{
      type: "plot.released";
      payload: Readonly<{
        plotId: string;
        actorId: ObjectId;
        /** The plot's plant. */
        objectId: ObjectId;
        standing: PlotStanding;
        /** The food on a crop that restarted. */
        lost?: Readonly<{ quantity: number }>;
      }>;
    }>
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
    }>
  | Readonly<{
      type: "plot.cleared" | "plot.planted";
      payload: Readonly<{ plotId: string; actorId: ObjectId; plantId: ObjectId }>;
    }>
  | Readonly<{
      type: "plot.seeds-gathered";
      /** `quantity` is the seed added to the plot's store. */
      payload: Readonly<{ plotId: string; actorId: ObjectId; plantId: ObjectId; quantity: number }>;
    }>;

function validate(schema: z.ZodType, value: unknown, path: string): void {
  refuse(schemaFaults(schema.safeParse(value).error?.issues ?? [], path));
}
const schemaFaults = (issues: readonly z.core.$ZodIssue[], path: string) =>
  issues.map(
    (issue) =>
      new EnvironmentValidationError([path, ...issue.path.map(String)].join("."), "invalid plots"),
  );

/** Validates `policy.plots`; each plot's plant must be a plant of `ecology`. */
export function validatePlots(
  value: unknown,
  ecology: EcologyPolicy | undefined,
  /** False when the ecology is refused itself: no plant is then unknown. */
  ecologyRead = true,
): asserts value is PlotsPolicy {
  together<void>((attempt) => {
    const issues = policySchema.safeParse(value).error?.issues ?? [];
    attempt(() => refuse(schemaFaults(issues, "policy.plots")));
    const refused = refusedBy(issues);
    const bad = (index: number, field: string, message: string) =>
      note(
        attempt,
        new EnvironmentValidationError(`policy.plots.entries[${index}].${field}`, message),
      );
    for (const [index, plot] of (value as PlotsPolicy).entries.entries()) {
      if (refused("entries", index)) continue;
      if (ecologyRead && !ecology?.plants.some((plant) => plant.objectId === plot.plantId))
        bad(index, "plantId", "a plot's plant must be an ecology plant");
      const open = plot.ownerActorId === undefined;
      for (const key of ["waterObjectId", "foodObjectId"] as const)
        if ((plot[key] === undefined) === open)
          bad(
            index,
            key,
            open
              ? "an open plot names its water and food holders"
              : "an owned plot names no holders",
          );
    }
  });
}
export function validatePlotState(value: unknown): asserts value is readonly PlotState[] {
  validate(stateSchema, value, "state.plots");
}
/** Genesis: every plot in policy order, with no grants and its declared seed stock. */
export function initialPlots(policy: PlotsPolicy): readonly PlotState[] {
  return policy.entries.map((plot) => ({
    plotId: plot.id,
    grants: [],
    ...(plot.seeds === undefined ? {} : { seeds: plot.seeds }),
  }));
}
/** Genesis: under a lapse rule, every owned plot is its owner's claim, tended at the world's birth. */
export function initialPlotClaims(policy: PlotsPolicy, epoch: SimTimeMs): readonly WorldClaim[] {
  const term = claimTerm(policy.claims, "claim");
  let claims: readonly WorldClaim[] = [];
  if (term !== undefined)
    for (const { id, ownerActorId } of policy.entries)
      if (ownerActorId !== undefined)
        claims = tendedClaims(
          claims,
          { place: "plot", id, tendedAt: epoch, tendedBy: ownerActorId, act: "claim" },
          term,
        );
  return claims;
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
    const open = plot.ownerActorId === undefined;
    if (open ? cursor.vacated !== undefined : cursor.holderActorId && !cursor.vacated)
      return `state.plots[${index}].vacated`;
    // Grants are the growers its holder, a grower or on an open plot a visitor, has asked to help.
    const holder = holderOf(plot, cursor);
    const holding = holder !== undefined && "actorId" in holder ? holder.actorId : undefined;
    if (cursor.grants.some((value) => holder === undefined || value.actorId === holding))
      return `state.plots[${index}].grants`;
    if (!open && cursor.holderPersonaId !== undefined)
      return `state.plots[${index}].holderPersonaId`;
    if (!open && cursor.helpers !== undefined) return `state.plots[${index}].helpers`;
  }
  return undefined;
}
/**
 * Whether an open plot's water (`waterObjectId`) or food (`foodObjectId`) holder is in place: an
 * entity of that resource in the plant's space, not itself an actor and outside every actor.
 */
export function openPlotHolderInPlace(
  state: WorldState,
  plot: PlotDeclaration,
  key: "waterObjectId" | "foodObjectId",
): boolean {
  const entity = (id: string | undefined) =>
    id === undefined ? undefined : findEntity(state.entities, id);
  const holder = entity(plot[key]);
  if (
    holder === undefined ||
    holder.resource?.kind !== (key === "waterObjectId" ? "water" : "food") ||
    holder.spaceId !== entity(plot.plantId)?.spaceId
  )
    return false;
  // Neither the holder nor any enclosing container may be an actor or in someone’s hands.
  const seen = new Set<string>();
  for (let at: typeof holder | undefined = holder; at !== undefined && !seen.has(at.objectId); ) {
    if (at.actor !== undefined || at.heldBy !== undefined) return false;
    seen.add(at.objectId);
    at = entity(at.containment?.containerId);
  }
  return true;
}
/**
 * Genesis: the first plot whose owner is not an actor (an entity with needs), or, for an open plot,
 * whose water or food holder is not in place (`openPlotHolderInPlace`); then the first declared water
 * source or vessel that is not a water holder, or is itself an actor; else undefined.
 */
export function plotOwnerDisagreement(
  policy: WorldBehaviorPolicy,
  state: WorldState,
): string | undefined {
  for (const [index, plot] of (policy.plots?.entries ?? []).entries()) {
    const at = `policy.plots.entries[${index}]`;
    if (plot.ownerActorId !== undefined) {
      const owner = findEntity(state.entities, plot.ownerActorId);
      if (owner?.actor === undefined) return `${at}.ownerActorId`;
      continue;
    }
    for (const key of ["waterObjectId", "foodObjectId"] as const)
      if (!openPlotHolderInPlace(state, plot, key)) return `${at}.${key}`;
  }
  const water = policy.plots?.water;
  const holdsWater = (id: string) => {
    const entity = findEntity(state.entities, id);
    return entity?.resource?.kind === "water" && entity.actor === undefined;
  };
  for (const [index, id] of (water?.sources ?? []).entries())
    if (!holdsWater(id)) return `policy.plots.water.sources[${index}]`;
  for (const [index, vessel] of (water?.vessels ?? []).entries())
    if (!holdsWater(vessel.objectId)) return `policy.plots.water.vessels[${index}].objectId`;
  return undefined;
}
/** Who holds a plot: the persona or actor that claimed it, or its declared owner until they leave. */
export type PlotHolder = Readonly<{ personaId: string } | { actorId: string }>;
function holderOf(plot: PlotDeclaration, cursor: PlotState): PlotHolder | undefined {
  if (cursor.holderPersonaId !== undefined) return { personaId: cursor.holderPersonaId };
  const actorId = cursor.holderActorId ?? (cursor.vacated ? undefined : plot.ownerActorId);
  return actorId === undefined ? undefined : { actorId };
}
export function plotHolder(
  policy: WorldBehaviorPolicy,
  state: Pick<WorldState, "plots">,
  plotId: string,
): PlotHolder | undefined {
  const plot = policy.plots?.entries.find((entry) => entry.id === plotId);
  const cursor = state.plots?.find((entry) => entry.plotId === plotId);
  return plot === undefined || cursor === undefined ? undefined : holderOf(plot, cursor);
}
/** Every plot an actor holds, in policy order: a pack may declare one owner for several. */
export function plotsHeldBy(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  actorId: string,
): readonly PlotDeclaration[] {
  return (policy.plots?.entries ?? []).filter((plot) => {
    const holder = plotHolder(policy, state, plot.id);
    return holder !== undefined && "actorId" in holder && holder.actorId === actorId;
  });
}

/**
 * The sections of `state` after the claim on a plot ends: nobody holds it or helps on it, and under
 * `restarts` its settled plant loses its food and grows again from its first stage. The can, basket
 * and seed store keep what they hold.
 *
 * With `offersStand`, its visitor's open offers outlast it, and each it leaves without its goods ends by
 * its own `trade.lapsed`. A journal from before offers lapsed does not say so: there the end of the claim
 * took every offer of theirs in which food or water went either way.
 */
export function endPlotClaim(
  state: WorldState,
  plotId: string,
  plantId: string,
  standing: PlotStanding,
  offersStand: boolean,
): WorldState {
  const cursor = state.plots?.find((entry) => entry.plotId === plotId);
  if (cursor === undefined) throw new EnvironmentValidationError("plotId", "unknown plot");
  const {
    holderPersonaId,
    holderActorId,
    helpers: _helpers,
    fallow,
    lastCropAct,
    ...rest
  } = cursor;
  const { claims: _claims, ...base } = state;
  const claims = endedClaims(state.claims, "plot", plotId);
  const next: WorldState = {
    ...base,
    ...(claims.length === 0 ? {} : { claims }),
    plots: state.plots!.map((entry) =>
      entry === cursor
        ? {
            ...rest,
            grants: [],
            // Only a declared owner holds a plot whose state names no holder.
            ...(holderPersonaId === undefined && holderActorId === undefined
              ? { vacated: true as const }
              : {}),
            ...(lastCropAct && standing === "stays" ? { lastCropAct } : {}),
            ...(fallow === true && standing === "stays" ? { fallow } : {}),
          }
        : entry,
    ),
    ...(offersStand || state.trades === undefined || holderPersonaId === undefined
      ? {}
      : {
          trades: state.trades.filter(
            (offer) =>
              !(
                ("personaId" in offer && offer.personaId === holderPersonaId) ||
                ("toPersonaId" in offer && offer.toPersonaId === holderPersonaId)
              ) ||
              ![offer.give, offer.want].some(
                (side) => "kind" in side && isBuiltInKind((side as { readonly kind: string }).kind),
              ),
          ),
        }),
  };
  if (standing === "stays") return next;
  const ecology = state.ecology;
  const plant = ecology?.plants.find((entry) => entry.objectId === plantId);
  if (ecology === undefined || plant?.integratedAt !== state.simulationTime)
    throw new EnvironmentValidationError("plantId", "only a settled crop restarts");
  const crop = findEntity(state.entities, plantId);
  return {
    ...next,
    ...(crop?.resource === undefined
      ? {}
      : {
          entities: withEntities(state.entities, [
            [plantId, { ...crop, resource: { ...crop.resource, quantity: 0 } }],
          ]),
        }),
    ecology: {
      ...ecology,
      plants: ecology.plants.map((entry) =>
        entry === plant ? { ...entry, stage: 0, growingMs: 0n } : entry,
      ),
    },
  };
}

/**
 * Whether `actorId` may `use` the plot: the actor holding it always may, anyone else only by a grant
 * of its holder, a grower or, on an open plot, a visitor.
 */
export function plotAllows(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  plotId: string,
  actorId: string | undefined,
  use: PlotUse,
): boolean {
  const plot = policy.plots?.entries.find((entry) => entry.id === plotId);
  if (plot === undefined || actorId === undefined) return false;
  const holder = plotHolder(policy, state, plotId);
  if (holder !== undefined && "actorId" in holder && holder.actorId === actorId) return true;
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
 * `uses.<use>`. `state` says who holds the plot now; without it, its holder is the declared owner.
 */
export function describePlotRefusal(
  policy: WorldBehaviorPolicy,
  context: Readonly<{ plotId?: string; fromObjectId?: string }>,
  refusal: Readonly<{ path: string; check?: string }>,
  state?: Pick<WorldState, "plots">,
): string | undefined {
  if (refusal.check?.startsWith("plot.") !== true) return undefined;
  const plot = policy.plots?.entries.find((entry) =>
    context.plotId === undefined
      ? entry.plantId === context.fromObjectId
      : entry.id === context.plotId,
  );
  if (plot === undefined) return `There is no plot ${context.plotId ?? context.fromObjectId}.`;
  if (refusal.check === "plot.held@1") return `Plot ${plot.name} already has a holder.`;
  if (refusal.check === "plot.holding@1") return "You already hold a plot; give it up first.";
  const holder = plotHolder(policy, state ?? { plots: initialPlots(policy.plots!) }, plot.id);
  if (holder === undefined)
    return refusal.check === "plot.reach@1"
      ? `Plot ${plot.name} has no holder; you must be where it grows to claim it.`
      : `Plot ${plot.name} has no holder; claim it first.`;
  if (!("actorId" in holder))
    return refusal.check === "plot.holder@1"
      ? `Plot ${plot.name} is held by a visitor; a grower who helps uses its own can and basket.`
      : refusal.check === "plot.permission@1"
        ? `Plot ${plot.name} is held by a visitor, who has not asked you to ${refusal.path.split(".").at(-1)} it.`
        : `Plot ${plot.name} is held by a visitor; you cannot do that to it now.`;
  const owned = `Plot ${plot.name} belongs to ${holder.actorId}`;
  switch (refusal.check) {
    case "plot.permission@1":
      return `${owned}, who has not allowed you to ${refusal.path.split(".").at(-1)} it.`;
    case "plot.owner@1":
      return `${owned}; only they may grant its use.`;
    case "plot.release@1":
      return `${owned}; only they may give it up.`;
    case "plot.reach@1":
      return `${owned}; you must be where it grows to tend it.`;
    case "plot.holder@1":
      return `${owned}; the holder must be yours or carried by you.`;
    case "plot.quantity@1":
      return `${owned}; there is not enough to do that.`;
    case "plot.spent@1":
      return `${owned}; its crop is still growing or holds food, so it cannot be cleared yet.`;
    case "plot.fallow@1":
      return `${owned}; it is already clear.`;
    case "plot.occupied@1":
      return `${owned}; it already has a crop, so clear it before planting.`;
    case "plot.seed@1":
      return `${owned}; it has no seed left to plant.`;
    case "plot.crop@1":
      return `${owned}; only its crop puts food on it.`;
    default:
      return `${owned}; you cannot tend it now.`;
  }
}

/**
 * Whether a plot's crop is spent: its plant holds no food and has no yielding stage after the one
 * `state` records. Callers settle growth first, so the stage is the one at `state.simulationTime`.
 */
export function cropSpent(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  plantId: string,
): boolean {
  const stages = policy.ecology?.plants.find((entry) => entry.objectId === plantId)?.stages;
  const entry = state.ecology?.plants.find((value) => value.objectId === plantId);
  const food = findEntity(state.entities, plantId)?.resource?.quantity ?? 0;
  return (
    stages !== undefined &&
    entry !== undefined &&
    food === 0 &&
    !stages.slice(entry.stage + 1).some((stage) => stage.yield !== undefined)
  );
}

/**
 * One English sentence for a refusal of a `water.*` check of `water.draw`, naming the source and
 * the vessel; undefined for any other refusal.
 */
export function describeWaterRefusal(
  payload: Readonly<{ sourceObjectId: string; vesselObjectId: string }>,
  refusal: Readonly<{ path: string; check?: string }>,
): string | undefined {
  const { sourceObjectId: source, vesselObjectId: vessel } = payload;
  switch (refusal.check) {
    case "water.source@1":
      return `${source} is not a well or barrel you can draw from.`;
    case "water.vessel@1":
      return `${vessel} is not a vessel you are carrying.`;
    case "water.reach@1":
      return `You are too far from ${source} to draw from it.`;
    case "water.empty@1":
      return `${source} is empty.`;
    case "water.full@1":
      return `${vessel} is already full.`;
    case "water.actor@1":
      return "Only you can draw water for yourself, and not while walking.";
    default:
      return undefined;
  }
}

/** The plain reason a refused `plot.*` or `water.draw` command records; undefined for any other. */
export function describeTendingRefusal(
  policy: WorldBehaviorPolicy,
  command: Readonly<{ type: string; payload: unknown }>,
  refusal: Readonly<{ path: string; check?: string }>,
  state?: Pick<WorldState, "plots">,
): string | undefined {
  if (command.type.startsWith("plot."))
    return describePlotRefusal(policy, command.payload as { plotId: string }, refusal, state);
  return command.type === "water.draw"
    ? describeWaterRefusal(command.payload as WaterDrawPayload, refusal)
    : undefined;
}
