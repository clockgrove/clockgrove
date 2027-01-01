import type { ObjectId } from "@clockgrove/contracts";
import { sentenceName } from "@clockgrove/contracts";
import {
  type ContainmentPayload,
  claimOn,
  claimTerm,
  createWorldState,
  cropSpent,
  DomainValidationError,
  distanceFloor,
  endPlotClaim,
  openPlotHolderInPlace,
  PLOT_MAX_HELPERS,
  PLOT_USES,
  type PlotClaimPayload,
  type PlotClearPayload,
  type PlotDeclaration,
  type PlotGrantPayload,
  type PlotHarvestPayload,
  type PlotHelper,
  type PlotReleasePayload,
  type PlotState,
  type PlotUse,
  type PlotWaterPayload,
  plotAllows,
  plotDisagreement,
  plotHolder,
  plotsHeldBy,
  reduceWorldEvent,
  tendedClaims,
  type VisitorPlotFact,
  type WaterDrawPayload,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
  workResident,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../../canonical.js";
import { reduceOnce } from "../../reducers/world.js";
import { plotScope, thingsScope } from "../../scopes.js";
import type { ActRun, WorldActs } from "../../world/acts.js";
import { claimLapse, plotEnd, plotNamed, TENDED_AFTER } from "../../world/claims.js";
import { worldContinuousAt } from "../../world/continuous.js";
import { executing } from "../../world/executing.js";
import type { WorldSemanticEvent } from "../../world/input.js";
import { clamp } from "../../world/limits.js";
import { vesselCapacity } from "../../world/resources.js";
import { heldBy, active as stillThere } from "../../world/things.js";
import { transferAvailablePath, transferBatchPath } from "../../world/transfers.js";
import { isAsh, usableResource } from "../ash.js";
import type { VisitorFamily } from "../family.js";

/** The plant's wetness after watering, capped at the ceiling of the needs/wetness arithmetic. */
export function wateredWetness(
  policy: WorldBehaviorPolicy,
  wetness: number,
  quantity: number,
): number {
  return Number(
    clamp(BigInt(wetness) + BigInt(quantity) * BigInt(policy.plots!.wetnessPerWaterUnit)),
  );
}
/** The plant's `growth.integrated` payload at the command instant, or undefined when settled. */
function plotGrowthAt(state: WorldState, policy: WorldBehaviorPolicy, plantId: string) {
  const growth = worldContinuousAt(state, policy, state.simulationTime, new Set([plantId]))
    .plants[0];
  return growth === undefined ? undefined : { ...growth, integratedAt: state.simulationTime };
}
/** A draw fills the vessel as far as the source and the vessel's capacity allow. */
function drawTransfer(state: WorldState, policy: WorldBehaviorPolicy, payload: WaterDrawPayload) {
  const held = (id: string) =>
    usableResource(
      state,
      state.entities.find((entry) => entry.objectId === id),
    )?.quantity ?? 0;
  const capacity = vesselCapacity(policy, payload.vesselObjectId);
  return {
    fromObjectId: payload.sourceObjectId as ObjectId,
    toObjectId: payload.vesselObjectId as ObjectId,
    kind: "water" as const,
    quantity: Math.min(held(payload.sourceObjectId), capacity - held(payload.vesselObjectId)),
  };
}
/**
 * The first `water.*` check a `water.draw` fails ([plots](../../../../domain/docs/plots.md#drawing-water)):
 * a declared source and a declared vessel the actor carries, the actor beside the source, water in
 * the source and room in the vessel.
 */
function waterRefusal(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  type: string,
  payload: unknown,
  effectiveActorId: string | undefined,
): { readonly path: string; readonly check: string } | undefined {
  if (type !== "water.draw") return undefined;
  const p = payload as WaterDrawPayload;
  const water = policy.plots?.water;
  const source = state.entities.find((entry) => entry.objectId === p.sourceObjectId);
  const supply = usableResource(state, source);
  if (
    water === undefined ||
    !water.sources.includes(p.sourceObjectId) ||
    source === undefined ||
    !stillThere(source) ||
    supply?.kind !== "water"
  )
    return { path: "payload.sourceObjectId", check: "water.source@1" };
  const actor = state.entities.find((entry) => entry.objectId === p.actorId);
  if (
    actor === undefined ||
    actor.actor === undefined ||
    !stillThere(actor) ||
    actor.movement?.status === "active"
  )
    return { path: "payload.actorId", check: "water.actor@1" };
  if (effectiveActorId !== p.actorId)
    return { path: "attribution.effectiveActorId", check: "water.actor@1" };
  const vessel = water.vessels.find((entry) => entry.objectId === p.vesselObjectId);
  const holder = heldBy(state, p.vesselObjectId, actor.objectId);
  const contents = usableResource(state, holder);
  if (vessel === undefined || holder === undefined || contents?.kind !== "water")
    return { path: "payload.vesselObjectId", check: "water.vessel@1" };
  if (
    actor.containment?.containerId !== undefined ||
    source.containment?.containerId !== undefined ||
    actor.spaceId !== source.spaceId ||
    actor.pose.frameId !== source.pose.frameId ||
    actor.pose.frameVersion !== source.pose.frameVersion ||
    distanceFloor(actor.pose.coordinates, source.pose.coordinates) > BigInt(water.reach)
  )
    return { path: "payload.actorId", check: "water.reach@1" };
  if (supply.quantity === 0) return { path: "payload.sourceObjectId", check: "water.empty@1" };
  if (contents.quantity >= vesselCapacity(policy, vessel.objectId))
    return { path: "payload.vesselObjectId", check: "water.full@1" };
  return undefined;
}
function harvestTransfer(policy: WorldBehaviorPolicy, payload: PlotHarvestPayload) {
  return {
    fromObjectId: plotNamed(policy, payload.plotId)!.plantId as ObjectId,
    toObjectId: payload.toObjectId as ObjectId,
    kind: "food" as const,
    quantity: payload.quantity,
  };
}

function waterAvailable(state: WorldState, can: WorldEntity) {
  const supply = usableResource(state, can);
  return supply?.kind === "water" ? supply.quantity : 0;
}

/** The open plot's own can or basket when `objectId` names it and it is in place. */
function openHolder(
  state: WorldState,
  plot: PlotDeclaration,
  key: "waterObjectId" | "foodObjectId",
  objectId: string,
): WorldEntity | undefined {
  return plot[key] === objectId && openPlotHolderInPlace(state, plot, key)
    ? state.entities.find((entry) => entry.objectId === objectId && stillThere(entry))
    : undefined;
}
/** Whether a visitor holds the plot, so what a grower does there is help. */
function heldByVisitor(policy: WorldBehaviorPolicy, state: WorldState, plotId: string): boolean {
  const holder = plotHolder(policy, state, plotId);
  return holder !== undefined && "personaId" in holder;
}
/**
 * The first plot check a command fails ([plots](../../../../domain/docs/plots.md)): a `plot.*` command,
 * or a transfer out of a plot's plant by an actor that is neither its holder nor granted `harvest`.
 */
function plotRefusal(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  type: string,
  payload: unknown,
  effectiveActorId: string | undefined,
): { readonly path: string; readonly check: string } | undefined {
  if (type === "resource.transfer" || type === "object.give") {
    const { fromObjectId: from, toObjectId: to } = payload as {
      fromObjectId: string;
      toObjectId: string;
    };
    // Only its crop's growth puts food on a plot's plant, so harvested seed is always grown.
    if (policy.plots?.entries.some((entry) => entry.plantId === to) === true)
      return { path: "payload.toObjectId", check: "plot.crop@1" };
    const plot = policy.plots?.entries.find((entry) => entry.plantId === from);
    if (plot === undefined) return undefined;
    if (!plotAllows(policy, state, plot.id, effectiveActorId, "harvest"))
      return { path: "uses.harvest", check: "plot.permission@1" };
    // What a helper picks on a visitor's plot is the visitor's.
    return heldByVisitor(policy, state, plot.id) && to !== plot.foodObjectId
      ? { path: "payload.toObjectId", check: "plot.holder@1" }
      : undefined;
  }
  if (
    type !== "plot.grant" &&
    type !== "plot.water" &&
    type !== "plot.harvest" &&
    type !== "plot.clear" &&
    type !== "plot.plant" &&
    type !== "plot.claim" &&
    type !== "plot.release"
  )
    return undefined;
  const p = payload as PlotGrantPayload & PlotWaterPayload & PlotHarvestPayload;
  const plot = plotNamed(policy, p.plotId);
  const plant = state.entities.find((entry) => entry.objectId === plot?.plantId);
  if (plot === undefined || plant === undefined || !stillThere(plant))
    return { path: "payload.plotId", check: "plot.plot@1" };
  const actor = state.entities.find((entry) => entry.objectId === p.actorId);
  if (
    actor === undefined ||
    actor.actor === undefined ||
    !stillThere(actor) ||
    actor.movement?.status === "active"
  )
    return { path: "payload.actorId", check: "plot.actor@1" };
  if (effectiveActorId !== p.actorId)
    return { path: "attribution.effectiveActorId", check: "plot.actor@1" };
  const holder = plotHolder(policy, state, plot.id);
  const holds = holder !== undefined && "actorId" in holder && holder.actorId === p.actorId;
  // A holder may give up a claim from anywhere.
  if (type === "plot.release")
    return holds ? undefined : { path: "payload.actorId", check: "plot.release@1" };
  const away =
    actor.containment?.containerId !== undefined || actor.spaceId !== plant.spaceId
      ? { path: "payload.actorId", check: "plot.reach@1" }
      : undefined;
  if (type === "plot.claim") {
    if (holder !== undefined) return { path: "payload.plotId", check: "plot.held@1" };
    if (plotsHeldBy(policy, state, p.actorId).length > 0)
      return { path: "payload.actorId", check: "plot.holding@1" };
    return away;
  }
  if (type === "plot.grant") {
    if (!holds) return { path: "payload.actorId", check: "plot.owner@1" };
    const grantee = state.entities.find((entry) => entry.objectId === p.granteeActorId);
    return grantee?.actor === undefined || p.granteeActorId === p.actorId
      ? { path: "payload.granteeActorId", check: "plot.actor@1" }
      : undefined;
  }
  const use = type.slice("plot.".length) as PlotUse;
  if (!plotAllows(policy, state, plot.id, p.actorId, use))
    return { path: `uses.${use}`, check: "plot.permission@1" };
  if (away !== undefined) return away;
  const cursor = state.plots?.find((entry) => entry.plotId === plot.id);
  if (type === "plot.harvest" && cursor?.fallow === true)
    return { path: "payload.plotId", check: "plot.fallow@1" };
  if (type === "plot.clear") {
    if (cursor?.fallow === true) return { path: "payload.plotId", check: "plot.fallow@1" };
    return cropSpent(policy, state, plot.plantId)
      ? undefined
      : { path: "payload.plotId", check: "plot.spent@1" };
  }
  if (type === "plot.plant") {
    if (cursor?.fallow !== true) return { path: "payload.plotId", check: "plot.occupied@1" };
    return (cursor.seeds ?? 0) < 1 ? { path: "payload.plotId", check: "plot.seed@1" } : undefined;
  }
  const key = type === "plot.water" ? "fromObjectId" : "toObjectId";
  // A helper on a visitor's plot uses that plot's own can and basket, where they stand.
  const store =
    holder !== undefined && "personaId" in holder
      ? openHolder(state, plot, use === "water" ? "waterObjectId" : "foodObjectId", p[key])
      : heldBy(state, p[key], actor.objectId);
  // A burned can in place still answers the quantity check, with no water.
  if (type === "plot.water" && store && isAsh(state, store.objectId))
    return { path: "payload.quantity", check: "plot.quantity@1" };
  if (!store || usableResource(state, store)?.kind !== (use === "water" ? "water" : "food"))
    return { path: `payload.${key}`, check: "plot.holder@1" };
  if (type === "plot.water")
    return waterAvailable(state, store) < p.quantity
      ? { path: "payload.quantity", check: "plot.quantity@1" }
      : undefined;
  const transfer = { schemaVersion: 1 as const, ...harvestTransfer(policy, p) };
  if (transferBatchPath(state, transfer) !== undefined)
    return { path: "payload.toObjectId", check: "plot.holder@1" };
  if (transferAvailablePath(state, transfer) !== undefined)
    return { path: "payload.quantity", check: "plot.quantity@1" };
  // The seed the harvest gathers must still fit the plot's store.
  return plot.seedsPerFood === undefined ||
    Number.isSafeInteger((cursor?.seeds ?? 0) + p.quantity * plot.seedsPerFood)
    ? undefined
    : { path: "payload.quantity", check: "plot.quantity@1" };
}
/** Whether two states hold the same plots and the same claims. */
function samePlots(left: WorldState, right: WorldState): boolean {
  const same = (a: unknown, b: unknown) =>
    a === b || canonicalSerialize(a ?? null) === canonicalSerialize(b ?? null);
  return same(left.plots, right.plots) && same(left.claims, right.claims);
}
/**
 * `plots.journaled@1`: every plot event and every transfer out of a plot's plant was allowed, and a
 * claim was tended or lapsed only as its rule says.
 */
function plotJournalDisagreement(
  initial: WorldState,
  final: WorldState,
  events: readonly WorldSemanticEvent[],
): string | undefined {
  const policy = executing.policy;
  const plantPlot = (id: string) => policy?.plots?.entries.find((entry) => entry.plantId === id);
  const relevant = events.some(
    (event) =>
      event.type === "plot.granted" ||
      event.type === "plot.watered" ||
      event.type === "plot.cleared" ||
      event.type === "plot.planted" ||
      event.type === "plot.seeds-gathered" ||
      event.type === "plot.claimed" ||
      event.type === "plot.released" ||
      event.type === "claim.tended" ||
      event.type === "claim.lapsed" ||
      (event.type === "resource.transferred" &&
        (event.payload.plotId !== undefined ||
          plantPlot(event.payload.fromObjectId) !== undefined ||
          plantPlot(event.payload.toObjectId) !== undefined)),
  );
  if (policy === undefined || !relevant)
    return relevant
      ? "events"
      : samePlots(initial, final)
        ? policy === undefined
          ? undefined
          : plotDisagreement(policy, final)
        : "state.plots";
  const mismatch = plotDisagreement(policy, final);
  if (mismatch !== undefined) return mismatch;
  let state = initial;
  for (const [index, event] of events.entries()) {
    const actor = event.attribution.effectiveActorId;
    let problem: string | undefined;
    if (event.type === "plot.granted") {
      problem = plotRefusal(state, policy, "plot.grant", event.payload, actor)?.path;
    } else if (event.type === "plot.watered") {
      const { plantId, wetness, ...ordinary } = event.payload;
      problem = plotRefusal(state, policy, "plot.water", ordinary, actor)?.path;
      const entry = state.ecology?.plants.find((plant) => plant.objectId === plantId);
      if (
        plotNamed(policy, ordinary.plotId)?.plantId !== plantId ||
        entry === undefined ||
        wetness !== wateredWetness(policy, entry.wetness, ordinary.quantity)
      )
        problem ??= "payload.wetness";
    } else if (event.type === "plot.cleared" || event.type === "plot.planted") {
      const { plantId, ...ordinary } = event.payload;
      const command = event.type === "plot.cleared" ? "plot.clear" : "plot.plant";
      problem = plotRefusal(state, policy, command, ordinary, actor)?.path;
      if (plotNamed(policy, ordinary.plotId)?.plantId !== plantId) problem ??= "payload.plantId";
    } else if (event.type === "plot.claimed") {
      const { objectId, ...ordinary } = event.payload;
      problem = plotRefusal(state, policy, "plot.claim", ordinary, actor)?.path;
      if (plotNamed(policy, ordinary.plotId)?.plantId !== objectId) problem ??= "payload.objectId";
    } else if (event.type === "plot.released") {
      const { actorId, ...ended } = event.payload;
      const { plotId } = ended;
      problem = plotRefusal(state, policy, "plot.release", { plotId, actorId }, actor)?.path;
      const standing = policy.plots?.claims?.standing;
      if (
        problem === undefined &&
        canonicalSerialize(ended) !== canonicalSerialize(plotEnd(state, policy, plotId, standing))
      )
        problem = "payload.standing";
    } else if (event.type === "claim.tended") {
      const { plotId, actorId, act, ...term } = event.payload;
      const before = events[index - 1];
      if (before === undefined || TENDED_AFTER[act]?.includes(before.type) !== true)
        problem = "type";
      else if (actorId !== actor || before.attribution.effectiveActorId !== actor)
        problem = "payload.actorId";
      else if ("plotId" in before.payload && before.payload.plotId !== plotId)
        problem = "payload.plotId";
      else if (
        canonicalSerialize(term) !==
        canonicalSerialize(claimTerm(policy.plots?.claims, act) ?? null)
      )
        problem = "payload.afterMs";
    } else if (event.type === "claim.lapsed") {
      const { payload } = event;
      const id =
        payload.place === "plot"
          ? payload.plotId
          : payload.place === "space"
            ? payload.spaceId
            : payload.objectId;
      const claim = claimOn(state, payload.place, id);
      if (claim?.deadline !== event.simulationTime) problem = "simulationTime";
      else if (canonicalSerialize(payload) !== canonicalSerialize(claimLapse(state, policy, claim)))
        problem = "payload";
    } else if (event.type === "plot.seeds-gathered") {
      // Seed follows, in the same command, the harvest transfer it was gathered from.
      const harvest = events[index - 1];
      const plot = plotNamed(policy, event.payload.plotId);
      if (
        plot?.seedsPerFood === undefined ||
        harvest?.type !== "resource.transferred" ||
        harvest.payload.fromObjectId !== plot.plantId ||
        event.payload.plantId !== plot.plantId ||
        event.payload.actorId !== actor ||
        event.payload.quantity !== harvest.payload.quantity * plot.seedsPerFood
      )
        problem = "payload.quantity";
      else if (state.plots?.find((entry) => entry.plotId === plot.id)?.fallow === true)
        problem = "payload.plotId";
    } else if (event.type === "resource.transferred") {
      const plot = plantPlot(event.payload.fromObjectId);
      if (event.payload.plotId !== plot?.id) problem = "payload.plotId";
      else if (plantPlot(event.payload.toObjectId) !== undefined) problem = "payload.toObjectId";
      else if (plot !== undefined && !plotAllows(policy, state, plot.id, actor, "harvest"))
        problem = "attribution.effectiveActorId";
      else if (
        plot !== undefined &&
        heldByVisitor(policy, state, plot.id) &&
        event.payload.toObjectId !== plot.foodObjectId
      )
        problem = "payload.toObjectId";
    }
    if (problem !== undefined) return `events[${index}].${problem}`;
    state = reduceOnce(state, event);
  }
  return samePlots(state, final) ? undefined : "state.plots";
}

/** What a visitor asks of an open plot ([plots](../../../../domain/docs/plots.md#open-plots-and-visitors)). */
export type VisitorPlotAction =
  | { readonly kind: "plot-claim"; readonly plotId: string }
  | { readonly kind: "plot-release"; readonly plotId: string }
  | {
      readonly kind: "plot-allow";
      readonly plotId: string;
      /** The helper: another visitor's persona id or a grower's actor id. */
      readonly personaId: string;
      readonly uses: readonly string[];
    }
  | { readonly kind: "plot-water"; readonly plotId: string; readonly quantity: number }
  | { readonly kind: "plot-harvest"; readonly plotId: string; readonly quantity: number }
  | { readonly kind: "plot-clear"; readonly plotId: string }
  | { readonly kind: "plot-plant"; readonly plotId: string }
  | { readonly kind: "plot-fill"; readonly plotId: string; readonly sourceObjectId: string };

export interface PlotVisitor {
  /** Only equipment this visitor can identify. */
  readonly equipment?: (
    id: string,
  ) => { readonly name: string; readonly article?: string } | undefined;
  readonly personaId: string;
  readonly spaceId: string;
  /**
   * The canonical id of the water source this visitor names, undefined when they know none by it.
   * Without it, a `sourceObjectId` is canonical.
   */
  readonly sourceOf?: (operand: string) => string | undefined;
  /**
   * Whom this visitor names to help, undefined when they know no one by it. Without it, the helper's
   * id is canonical.
   */
  readonly partyOf?: (operand: string) => string | undefined;
}

export type VisitorPlotRefusalCode =
  | "unknown-plot"
  | "not-open"
  | "held"
  | "has-plot"
  | "not-here"
  | "not-holder"
  | "invalid-helper"
  | "invalid-uses"
  | "helpers-full"
  | "unwilling"
  | "not-allowed"
  | "invalid-quantity"
  | "short"
  | "full"
  | "misplaced"
  | "growing"
  | "fallow"
  | "occupied"
  | "no-seed"
  | "not-source"
  | "not-vessel"
  | "too-far"
  | "empty";

export type VisitorPlotDecision =
  | { readonly ok: true; readonly fact: VisitorPlotFact; readonly state: WorldState }
  | { readonly ok: false; readonly code: VisitorPlotRefusalCode; readonly reason: string };

type Refusal = Extract<VisitorPlotDecision, { ok: false }>;

function refuse(code: VisitorPlotRefusalCode, reason: string): Refusal {
  return { ok: false, code, reason };
}

function active(entity: WorldEntity | undefined): entity is WorldEntity {
  return (
    entity !== undefined && (entity.lifecycle === undefined || entity.lifecycle.status === "active")
  );
}

function entityOf(state: WorldState, objectId: string): WorldEntity | undefined {
  return state.entities.find((entry) => entry.objectId === objectId);
}

function isName(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 512 && value.trim() === value
  );
}

function decide(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  visitor: PlotVisitor,
  action: VisitorPlotAction,
): VisitorPlotFact | Refusal {
  const plot = policy.plots?.entries.find((entry) => entry.id === action.plotId);
  const crop = plot === undefined ? undefined : entityOf(state, plot.plantId);
  const cursor = state.plots?.find((entry) => entry.plotId === action.plotId);
  if (plot === undefined || cursor === undefined || !active(crop))
    return refuse("unknown-plot", "There is no such plot.");
  if (plot.ownerActorId !== undefined)
    return refuse(
      "not-open",
      cursor.vacated === true
        ? `${plot.name} is a grower's plot, and only a grower may claim it.`
        : `${plot.name} belongs to a grower.`,
    );
  const { personaId } = visitor;
  const holder = plotHolder(policy, state, plot.id);
  const here = visitor.spaceId === crop.spaceId;
  const notHere = refuse("not-here", `You must be where ${plot.name} grows.`);
  switch (action.kind) {
    case "plot-claim":
      if (holder !== undefined) return refuse("held", `${plot.name} already has a holder.`);
      if (state.plots!.some((entry) => entry.holderPersonaId === personaId))
        return refuse("has-plot", "You already hold a plot.");
      if (!here) return notHere;
      return { action: "plot-claim", personaId, plotId: plot.id };
    case "plot-release": {
      // A holder may give up a claim from anywhere.
      if (cursor.holderPersonaId !== personaId)
        return refuse("not-holder", `You do not hold ${plot.name}.`);
      const { standing } = plotEnd(state, policy, plot.id, policy.plots?.claims?.standing);
      return {
        action: "plot-release",
        personaId,
        plotId: plot.id,
        plantId: plot.plantId,
        standing,
        growth: standing === "restarts" ? settledGrowth(policy, state, plot.plantId) : null,
        offersStand: true,
      };
    }
    case "plot-allow": {
      if (cursor.holderPersonaId !== personaId)
        return refuse("not-holder", `You do not hold ${plot.name}.`);
      if (!isName(action.personaId) || action.personaId === personaId)
        return refuse("invalid-helper", "Name someone else to help you.");
      const uses = [...new Set(action.uses)].sort();
      if (!uses.every((use) => (PLOT_USES as readonly string[]).includes(use)))
        return refuse(
          "invalid-uses",
          "A helper may clear, harvest, plant or water, and nothing else.",
        );
      const helperId =
        visitor.partyOf === undefined ? action.personaId : visitor.partyOf(action.personaId);
      if (helperId === undefined)
        return refuse("invalid-helper", `No such grower lives where ${plot.name} grows.`);
      const asked = entityOf(state, helperId);
      if (asked?.actor !== undefined) {
        const helps: readonly string[] = workResident(policy, helperId)?.helps ?? [];
        // A grower helps only where it lives and only as it is willing to.
        if (uses.length > 0 && (!active(asked) || asked.spaceId !== crop.spaceId))
          return refuse("invalid-helper", `No such grower lives where ${plot.name} grows.`);
        if (!uses.every((use) => helps.includes(use)))
          return refuse(
            "unwilling",
            helps.length === 0
              ? "They have enough to do on their own plot."
              : `They will help you only to ${helps.join(", ")}.`,
          );
      }
      const helpers = [
        ...(cursor.helpers ?? []).map((entry) => entry.personaId),
        ...cursor.grants.map((entry) => entry.actorId),
      ];
      if (uses.length > 0 && helpers.length >= PLOT_MAX_HELPERS && !helpers.includes(helperId))
        return refuse(
          "helpers-full",
          `${plot.name} already has ${PLOT_MAX_HELPERS} helpers, the most a plot may have.`,
        );
      return {
        action: "plot-allow",
        personaId,
        plotId: plot.id,
        ...(asked?.actor === undefined
          ? { helperPersonaId: helperId }
          : { helperActorId: helperId }),
        uses: uses as PlotUse[],
      };
    }
    case "plot-water":
    case "plot-harvest":
    case "plot-clear":
    case "plot-plant":
    case "plot-fill": {
      const use = USES[action.kind];
      if (holder === undefined)
        return refuse("not-allowed", `${plot.name} has no holder; claim it first.`);
      if (!allowed(cursor, personaId, use))
        return refuse(
          "not-allowed",
          `${plot.name} is held by someone who has not allowed you to ${use} it.`,
        );
      if (!here) return notHere;
      if (action.kind === "plot-clear") return clear(policy, state, plot, cursor, personaId);
      if (action.kind === "plot-plant") return plant(policy, state, plot, cursor, personaId);
      const vessel = action.kind !== "plot-harvest";
      const item = visitor.equipment?.(vessel ? plot.waterObjectId! : plot.foodObjectId!);
      const subject = item ? sentenceName(item, true) : vessel ? "The vessel" : "The container";
      if (action.kind === "plot-fill")
        return fill(
          policy,
          state,
          plot,
          personaId,
          subject,
          visitor.sourceOf === undefined
            ? action.sourceObjectId
            : visitor.sourceOf(action.sourceObjectId),
        );
      const { quantity } = action;
      if (!Number.isSafeInteger(quantity) || quantity <= 0)
        return refuse("invalid-quantity", "Give a whole number of at least one.");
      return action.kind === "plot-water"
        ? water(policy, state, plot, personaId, quantity, subject)
        : harvest(state, plot, cursor, personaId, quantity, subject);
    }
  }
}

/** The use each tending action needs: whoever may water a plot may also fill its can. */
const USES = {
  "plot-water": "water",
  "plot-fill": "water",
  "plot-harvest": "harvest",
  "plot-clear": "clear",
  "plot-plant": "plant",
} as const satisfies Partial<Record<VisitorPlotAction["kind"], PlotUse>>;

/** A can or basket a visitor uses must still be in place: in the plant's space, outside every actor. */
function misplaced(
  subject: string,
  state: WorldState,
  plot: PlotDeclaration,
  key: "waterObjectId" | "foodObjectId",
) {
  return openPlotHolderInPlace(state, plot, key)
    ? undefined
    : refuse("misplaced", `${subject} of ${plot.name} is not where it grows.`);
}

/** The plant's growth integrated to `state.simulationTime`, or null when already settled there. */
function settledGrowth(policy: WorldBehaviorPolicy, state: WorldState, plantId: string) {
  const integrated = worldContinuousAt(state, policy, state.simulationTime, new Set([plantId]))
    .plants[0];
  return integrated === undefined ? null : { ...integrated, integratedAt: state.simulationTime };
}

/** Clear a spent crop, as the kernel's `plot.clear` does: spoiled, or picked with no yield to come. */
function clear(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  plot: PlotDeclaration,
  cursor: PlotState,
  personaId: string,
): VisitorPlotFact | Refusal {
  if (cursor.fallow === true) return refuse("fallow", `${plot.name} is already clear.`);
  if (!cropSpent(policy, state, plot.plantId))
    return refuse(
      "growing",
      `${plot.name} is still growing or holds food; clear it once its crop is spent.`,
    );
  return {
    action: "plot-clear",
    personaId,
    plotId: plot.id,
    plantId: plot.plantId,
    growth: settledGrowth(policy, state, plot.plantId),
  };
}

/** Plant a cleared plot with one seed from its store, as the kernel's `plot.plant` does. */
function plant(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  plot: PlotDeclaration,
  cursor: PlotState,
  personaId: string,
): VisitorPlotFact | Refusal {
  if (cursor.fallow !== true)
    return refuse("occupied", `${plot.name} already has a crop; clear it before planting.`);
  if ((cursor.seeds ?? 0) < 1) return refuse("no-seed", `${plot.name} has no seed left to plant.`);
  return {
    action: "plot-plant",
    personaId,
    plotId: plot.id,
    plantId: plot.plantId,
    growth: settledGrowth(policy, state, plot.plantId),
  };
}

/**
 * Fill the plot's can from a declared source, by the amount the kernel's `water.draw` would move. A
 * visitor has a place but no position in it, so beside a source means in the same space.
 */
function fill(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  plot: PlotDeclaration,
  personaId: string,
  subject: string,
  sourceObjectId: string | undefined,
): VisitorPlotFact | Refusal {
  const declared = policy.plots?.water;
  const source = sourceObjectId === undefined ? undefined : entityOf(state, sourceObjectId);
  const supply = usableResource(state, source);
  if (
    declared === undefined ||
    sourceObjectId === undefined ||
    !declared.sources.includes(sourceObjectId) ||
    !active(source) ||
    supply?.kind !== "water"
  )
    return refuse("not-source", "That is not a well or barrel you can draw from.");
  const away = misplaced(subject, state, plot, "waterObjectId");
  if (away !== undefined) return away;
  const can = entityOf(state, plot.waterObjectId!);
  if (
    !active(can) ||
    isAsh(state, can.objectId) ||
    !declared.vessels.some((vessel) => vessel.objectId === can.objectId)
  )
    return refuse("not-vessel", `${subject} at ${plot.name} cannot be filled.`);
  if (source.containment?.containerId !== undefined || source.spaceId !== can.spaceId)
    return refuse("too-far", "You are too far from that to draw from it.");
  if (supply.quantity === 0) return refuse("empty", "There is no water left in that.");
  const room = vesselCapacity(policy, can.objectId) - usableResource(state, can)!.quantity;
  if (room <= 0) return refuse("full", `${subject} at ${plot.name} is already full.`);
  return {
    action: "plot-fill",
    personaId,
    plotId: plot.id,
    fromObjectId: source.objectId,
    toObjectId: can.objectId,
    quantity: Math.min(supply.quantity, room),
  };
}

function allowed(cursor: PlotState, personaId: string, use: PlotUse): boolean {
  return (
    cursor.holderPersonaId === personaId ||
    cursor.helpers?.find((entry) => entry.personaId === personaId)?.uses.includes(use) === true
  );
}

/** The same settling and arithmetic as the kernel's `plot.water`. */
function water(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  plot: PlotDeclaration,
  personaId: string,
  quantity: number,
  subject: string,
): VisitorPlotFact | Refusal {
  const can = entityOf(state, plot.waterObjectId!);
  const away = misplaced(subject, state, plot, "waterObjectId");
  if (away !== undefined) return away;
  if (!active(can) || waterAvailable(state, can) < quantity)
    return refuse("short", `${subject} at ${plot.name} holds less than that.`);
  const growth = settledGrowth(policy, state, plot.plantId);
  const before = state.ecology!.plants.find((entry) => entry.objectId === plot.plantId)!;
  return {
    action: "plot-water",
    personaId,
    plotId: plot.id,
    plantId: plot.plantId,
    fromObjectId: can.objectId,
    quantity,
    wetness: wateredWetness(policy, growth?.wetness ?? before.wetness, quantity),
    growth,
  };
}

/** The same transfer and seed checks as the kernel's `plot.harvest`, into the plot's basket. */
function harvest(
  state: WorldState,
  plot: PlotDeclaration,
  cursor: PlotState,
  personaId: string,
  quantity: number,
  subject: string,
): VisitorPlotFact | Refusal {
  if (cursor.fallow === true)
    return refuse("fallow", `${plot.name} is clear; there is nothing to harvest.`);
  const basket = entityOf(state, plot.foodObjectId!);
  const away = misplaced(subject, state, plot, "foodObjectId");
  if (away !== undefined) return away;
  const source = entityOf(state, plot.plantId)!;
  const supply = usableResource(state, source);
  if (supply?.kind !== "food" || supply.quantity < quantity)
    return refuse("short", `${plot.name} has not that much food ready.`);
  const transfer = {
    schemaVersion: 1,
    fromObjectId: plot.plantId,
    toObjectId: plot.foodObjectId!,
    kind: "food",
    quantity,
  } as ContainmentPayload<"resource.transfer">;
  if (
    !active(basket) ||
    transferBatchPath(state, transfer) !== undefined ||
    transferAvailablePath(state, transfer) !== undefined
  )
    return refuse("full", `${subject} at ${plot.name} cannot take that now.`);
  const seeds = quantity * (plot.seedsPerFood ?? 0);
  if (!Number.isSafeInteger((cursor.seeds ?? 0) + seeds))
    return refuse("full", `${plot.name} cannot store that much seed.`);
  return {
    action: "plot-harvest",
    personaId,
    plotId: plot.id,
    plantId: plot.plantId,
    toObjectId: basket.objectId,
    quantity,
    ...(seeds === 0 ? {} : { seeds }),
  };
}

/**
 * Decide one visitor action on an open plot; on success return the fact and the state after
 * applying it. It reads no clock and no random stream: water settles at `state.simulationTime`.
 */
export function decideVisitorPlot(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  visitor: PlotVisitor,
  action: VisitorPlotAction,
): VisitorPlotDecision {
  const settled = decide(policy, state, visitor, action);
  if ("ok" in settled) return settled;
  const term = claimTerm(policy.plots?.claims, settled.action.slice("plot-".length));
  const decided = term === undefined ? settled : { ...settled, term };
  return { ok: true, fact: decided, state: applyVisitorPlotFact(state, decided) };
}

function fail(field: string, message: string): never {
  throw new DomainValidationError(`fact.${field}`, message);
}

/** Runs the existing reducer on an unjournaled event built from the fact. */
function reduce(
  state: WorldState,
  personaId: string,
  simulationTime: WorldState["simulationTime"],
  event: Pick<WorldEvent, "type" | "payload">,
): WorldState {
  return reduceWorldEvent(state, {
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    partitionId: state.partitionId,
    simulationTime,
    attribution: {
      personaId,
      effectiveActorId: personaId,
      causalRootActionId: "visitor-plot",
      authorityDecisionId: "visitor-plot",
    },
    policyVersions: {},
    schemaVersion: 1,
    ...event,
  } as WorldEvent);
}

/**
 * Apply a recorded visitor plot fact without policy. Revision and simulation time are unchanged:
 * the fact is not a journal event. Throws `DomainValidationError` at `fact...` when it cannot apply.
 */
export function applyVisitorPlotFact(state: WorldState, fact: VisitorPlotFact): WorldState {
  const next = applyAct(state, fact);
  if (fact.term === undefined) return next;
  if (fact.action === "plot-release") fail("term", "giving up a plot does not tend it");
  const tended = {
    place: "plot",
    id: fact.plotId,
    tendedAt: state.simulationTime,
    tendedBy: fact.personaId,
    act: fact.action.slice("plot-".length),
  } as const;
  return createWorldState({ ...next, claims: tendedClaims(state.claims, tended, fact.term) });
}

function applyAct(state: WorldState, fact: VisitorPlotFact): WorldState {
  const cursor = state.plots?.find((entry) => entry.plotId === fact.plotId);
  if (cursor === undefined) fail("plotId", "unknown plot");
  const withPlot = (next: PlotState) =>
    createWorldState({
      ...state,
      plots: state.plots!.map((entry) => (entry === cursor ? next : entry)),
    });
  switch (fact.action) {
    case "plot-claim":
      if (cursor.holderPersonaId !== undefined || cursor.holderActorId !== undefined)
        fail("plotId", "the plot already has a holder");
      if (state.plots!.some((entry) => entry.holderPersonaId === fact.personaId))
        fail("personaId", "already holds a plot");
      return withPlot({ ...cursor, holderPersonaId: fact.personaId });
    case "plot-release": {
      if (cursor.holderPersonaId !== fact.personaId) fail("personaId", "not the holder");
      if (fact.growth !== null && fact.growth.objectId !== fact.plantId)
        fail("growth", "growth of another plant");
      try {
        const settled =
          fact.growth === null
            ? state
            : reduce(state, fact.personaId, fact.growth.integratedAt, {
                type: "growth.integrated",
                payload: fact.growth,
              } as Pick<WorldEvent, "type" | "payload">);
        return createWorldState({
          ...endPlotClaim(
            settled,
            fact.plotId,
            fact.plantId,
            fact.standing,
            fact.offersStand === true,
          ),
          revision: state.revision,
          simulationTime: state.simulationTime,
        });
      } catch (error) {
        return fail("standing", error instanceof Error ? error.message : "cannot end the claim");
      }
    }
    case "plot-allow": {
      if (cursor.holderPersonaId !== fact.personaId) fail("personaId", "not the holder");
      if ("helperActorId" in fact) {
        if (entityOf(state, fact.helperActorId)?.actor === undefined)
          fail("helperActorId", "not a grower");
        const actorId = fact.helperActorId as ObjectId;
        const grants = cursor.grants.filter((entry) => entry.actorId !== actorId);
        if (fact.uses.length > 0) grants.push({ actorId, uses: fact.uses });
        grants.sort((left, right) => (left.actorId < right.actorId ? -1 : 1));
        try {
          return withPlot({ ...cursor, grants });
        } catch {
          return fail("uses", "invalid uses");
        }
      }
      const helpers: PlotHelper[] = (cursor.helpers ?? []).filter(
        (entry) => entry.personaId !== fact.helperPersonaId,
      );
      if (fact.uses.length > 0) helpers.push({ personaId: fact.helperPersonaId, uses: fact.uses });
      helpers.sort((left, right) => (left.personaId < right.personaId ? -1 : 1));
      const { helpers: _old, ...rest } = cursor;
      try {
        return withPlot(helpers.length === 0 ? rest : { ...rest, helpers });
      } catch {
        return fail("helperPersonaId", "invalid helper");
      }
    }
    case "plot-water":
    case "plot-harvest":
    case "plot-clear":
    case "plot-plant":
    case "plot-fill": {
      const use = USES[fact.action];
      if (cursor.holderPersonaId === undefined) fail("plotId", "the plot has no holder");
      if (!allowed(cursor, fact.personaId, use)) fail("personaId", `not allowed to ${use}`);
      const next = tend(state, fact);
      return createWorldState({
        ...next,
        revision: state.revision,
        simulationTime: state.simulationTime,
      });
    }
  }
}

type TendingFact = Extract<VisitorPlotFact, { action: keyof typeof USES }>;

/** The state after a tending fact's events, each through the reducer a grower's command uses. */
function tend(state: WorldState, fact: TendingFact): WorldState {
  if ("quantity" in fact) {
    const source = entityOf(
      state,
      fact.action === "plot-harvest" ? fact.plantId : fact.fromObjectId,
    );
    const supply = usableResource(state, source);
    if (
      !Number.isSafeInteger(fact.quantity) ||
      fact.quantity <= 0 ||
      supply === undefined ||
      supply.quantity < fact.quantity
    )
      fail("quantity", "insufficient quantity");
    if ("toObjectId" in fact && entityOf(state, fact.toObjectId) === undefined)
      fail("toObjectId", "unknown holder");
  }
  let next = state;
  const step = (type: WorldEvent["type"], payload: unknown, at = state.simulationTime) => {
    next = reduce(next, fact.personaId, at, { type, payload } as Pick<
      WorldEvent,
      "type" | "payload"
    >);
  };
  if ("growth" in fact && fact.growth !== null && fact.growth.objectId !== fact.plantId)
    fail("growth", "growth of another plant");
  // Visitor facts supply a persona in the actor slot. Remove that temporary credit below.
  const { plotId, personaId: actorId } = fact;
  try {
    if ("growth" in fact && fact.growth !== null)
      step("growth.integrated", fact.growth, fact.growth.integratedAt);
    switch (fact.action) {
      case "plot-water":
        step("plot.watered", {
          plotId,
          actorId,
          fromObjectId: fact.fromObjectId,
          plantId: fact.plantId,
          quantity: fact.quantity,
          wetness: fact.wetness,
        });
        break;
      case "plot-fill":
      case "plot-harvest":
        step("resource.transferred", {
          fromObjectId: fact.action === "plot-fill" ? fact.fromObjectId : fact.plantId,
          toObjectId: fact.toObjectId,
          kind: fact.action === "plot-fill" ? "water" : "food",
          quantity: fact.quantity,
        });
        if (fact.action === "plot-harvest" && fact.seeds !== undefined)
          step("plot.seeds-gathered", {
            plotId,
            actorId,
            plantId: fact.plantId,
            quantity: fact.seeds,
          });
        break;
      case "plot-clear":
      case "plot-plant":
        step(fact.action === "plot-clear" ? "plot.cleared" : "plot.planted", {
          plotId,
          actorId,
          plantId: fact.plantId,
        });
    }
  } catch (error) {
    if (error instanceof DomainValidationError) fail("action", error.message);
    throw error;
  }
  if (fact.action === "plot-fill") return next;
  // Visitor work supersedes resident work, even on a harvest that gathered no seed.
  return {
    ...next,
    plots: next.plots!.map((plot) => {
      if (plot.plotId !== plotId || !plot.lastCropAct) return plot;
      const { lastCropAct: _last, ...rest } = plot;
      return rest;
    }),
  };
}

/** Clears or replants a plot. */
function restartPlot({ state, input, type, payload, emit }: ActRun): void {
  const p = payload as PlotClearPayload;
  const plantId = plotNamed(input.pack.pack.policy, p.plotId)!.plantId as ObjectId;
  // Growth settles to the command instant, so the crop is judged and restarted from there.
  const growth = plotGrowthAt(state, input.pack.pack.policy, plantId);
  if (growth !== undefined) emit({ type: "growth.integrated", payload: growth });
  emit({
    type: type === "plot.clear" ? "plot.cleared" : "plot.planted",
    payload: { plotId: p.plotId, actorId: p.actorId as ObjectId, plantId },
  });
}

const plotActs: WorldActs = {
  refuses: (...asked) => (plotRefusal(...asked) ?? waterRefusal(...asked))?.path,
  acts: {
    "plot.grant": {
      scope: plotScope,
      emits: ["plot.granted", "claim.tended"],
      run: ({ payload, emit }) => {
        const p = payload as PlotGrantPayload;
        const { schemaVersion: _version, ...granted } = p;
        emit({ type: "plot.granted", payload: { ...granted, uses: [...p.uses].sort() } });
      },
    },
    "plot.water": {
      scope: plotScope,
      emits: ["growth.integrated", "plot.watered", "claim.tended"],
      bringsDecisionsForward: true,
      run: ({ state, input, payload, emit }) => {
        const p = payload as PlotWaterPayload;
        const policy = input.pack.pack.policy;
        const plantId = plotNamed(policy, p.plotId)!.plantId;
        // Growth and wetness settle to the command instant before the water lands.
        const growth = plotGrowthAt(state, policy, plantId);
        if (growth !== undefined) emit({ type: "growth.integrated", payload: growth });
        const before = state.ecology!.plants.find((entry) => entry.objectId === plantId)!;
        emit({
          type: "plot.watered",
          payload: {
            plotId: p.plotId,
            actorId: p.actorId,
            fromObjectId: p.fromObjectId,
            quantity: p.quantity,
            plantId,
            wetness: wateredWetness(policy, growth?.wetness ?? before.wetness, p.quantity),
          },
        });
      },
    },
    "plot.harvest": {
      scope: plotScope,
      emits: ["resource.transferred", "plot.seeds-gathered", "claim.tended"],
      bringsDecisionsForward: true,
      run: ({ input, payload, emit }) => {
        const p = payload as PlotHarvestPayload;
        const plot = plotNamed(input.pack.pack.policy, p.plotId)!;
        emit({
          type: "resource.transferred",
          payload: harvestTransfer(input.pack.pack.policy, p),
        });
        if (plot.seedsPerFood !== undefined)
          emit({
            type: "plot.seeds-gathered",
            payload: {
              plotId: p.plotId,
              actorId: p.actorId as ObjectId,
              plantId: plot.plantId as ObjectId,
              quantity: p.quantity * plot.seedsPerFood,
            },
          });
      },
    },
    "plot.clear": {
      scope: plotScope,
      emits: ["growth.integrated", "plot.cleared", "claim.tended"],
      run: restartPlot,
    },
    "plot.plant": {
      scope: plotScope,
      emits: ["growth.integrated", "plot.planted", "claim.tended"],
      run: restartPlot,
    },
    "plot.claim": {
      scope: plotScope,
      emits: ["plot.claimed", "claim.tended"],
      run: ({ input, payload, emit }) => {
        const p = payload as PlotClaimPayload;
        const { plantId } = plotNamed(input.pack.pack.policy, p.plotId)!;
        emit({
          type: "plot.claimed",
          payload: {
            plotId: p.plotId,
            actorId: p.actorId as ObjectId,
            objectId: plantId as ObjectId,
          },
        });
      },
    },
    "plot.release": {
      scope: plotScope,
      emits: ["growth.integrated", "plot.released"],
      bringsDecisionsForward: true,
      run: ({ state, input, payload, emit }) => {
        const p = payload as PlotReleasePayload;
        const policy = input.pack.pack.policy;
        const ended = plotEnd(state, policy, p.plotId, policy.plots?.claims?.standing);
        const growth =
          ended.standing === "restarts" ? plotGrowthAt(state, policy, ended.objectId) : undefined;
        if (growth !== undefined) emit({ type: "growth.integrated", payload: growth });
        emit({ type: "plot.released", payload: { ...ended, actorId: p.actorId as ObjectId } });
      },
    },
    "water.draw": {
      scope: thingsScope("actorId", "sourceObjectId", "vesselObjectId"),
      emits: ["resource.transferred"],
      bringsDecisionsForward: true,
      run: ({ state, input, payload, emit }) => {
        emit({
          type: "resource.transferred",
          payload: drawTransfer(state, input.pack.pack.policy, payload as WaterDrawPayload),
        });
      },
    },
  },
  checks: [
    {
      order: 40,
      register: ({ preconditions }) =>
        preconditions.register({
          name: "plots.state-matches-policy",
          version: 1,
          readsPolicy: true,
          check: ({ state, input }) => plotDisagreement(input.pack.pack.policy, state),
        }),
    },
    {
      order: 50,
      register: ({ registerPre }) =>
        [
          "plot.actor",
          "plot.holder",
          "plot.owner",
          "plot.permission",
          "plot.plot",
          "plot.quantity",
          "plot.reach",
          "plot.spent",
          "plot.fallow",
          "plot.occupied",
          "plot.seed",
          "plot.crop",
          "plot.held",
          "plot.holding",
          "plot.release",
        ].map((name) =>
          registerPre(name, ({ state, payload, input, command }) => {
            const refused = plotRefusal(
              state,
              input.pack.pack.policy,
              command.type,
              payload,
              // A declared process's transfer is re-checked without an attribution: never an owner.
              (input.attribution as { effectiveActorId?: string } | undefined)?.effectiveActorId,
            );
            return refused?.check === `${name}@1` ? refused.path : undefined;
          }),
        ),
    },
    {
      order: 60,
      register: ({ registerPre }) =>
        [
          "water.source",
          "water.actor",
          "water.vessel",
          "water.reach",
          "water.empty",
          "water.full",
        ].map((name) =>
          registerPre(name, ({ state, payload, input, command }) => {
            const refused = waterRefusal(
              state,
              input.pack.pack.policy,
              command.type,
              payload,
              (input.attribution as { effectiveActorId?: string } | undefined)?.effectiveActorId,
            );
            return refused?.check === `${name}@1` ? refused.path : undefined;
          }),
        ),
    },
    {
      order: 70,
      register: ({ invariants }) =>
        invariants.register({
          name: "plots.journaled",
          version: 1,
          readsPolicy: true,
          check: ({ initial, state, events }) => plotJournalDisagreement(initial, state, events),
        }),
    },
  ],
};

declare module "../family.js" {
  interface VisitorFamilies {
    plots: true;
  }
}

export const plotsFamily: VisitorFamily<"plots"> = {
  id: "plots",
  lengths: {
    "plot-claim": 60_000,
    "plot-release": 0,
    "plot-allow": 60_000,
    "plot-water": 180_000,
    "plot-harvest": 300_000,
    "plot-clear": 300_000,
    "plot-plant": 300_000,
    "plot-fill": 60_000,
  },
  world: plotActs,
};
