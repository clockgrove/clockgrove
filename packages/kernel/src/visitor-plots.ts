import {
  type ContainmentPayload,
  claimTerm,
  createWorldState,
  cropSpent,
  DomainValidationError,
  endPlotClaim,
  openPlotHolderInPlace,
  PLOT_MAX_HELPERS,
  PLOT_USES,
  type PlotDeclaration,
  type PlotHelper,
  type PlotState,
  type PlotUse,
  plotHolder,
  reduceWorldEvent,
  tendedClaims,
  type VisitorPlotFact,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import {
  plotEnd,
  transferAvailablePath,
  transferBatchPath,
  vesselCapacity,
  wateredWetness,
  worldContinuousAt,
} from "./world.js";

/** What a visitor asks of an open plot ([plots](../../domain/docs/plots.md#open-plots-and-visitors)). */
export type VisitorPlotAction =
  | { readonly kind: "plot-claim"; readonly plotId: string }
  | { readonly kind: "plot-release"; readonly plotId: string }
  | {
      readonly kind: "plot-allow";
      readonly plotId: string;
      readonly personaId: string;
      readonly uses: readonly string[];
    }
  | { readonly kind: "plot-water"; readonly plotId: string; readonly quantity: number }
  | { readonly kind: "plot-harvest"; readonly plotId: string; readonly quantity: number }
  | { readonly kind: "plot-clear"; readonly plotId: string }
  | { readonly kind: "plot-plant"; readonly plotId: string }
  | { readonly kind: "plot-fill"; readonly plotId: string; readonly sourceObjectId: string };

export interface PlotVisitor {
  readonly personaId: string;
  readonly spaceId: string;
  /**
   * The canonical id of the water source this visitor names, undefined when they know none by it.
   * Without it, a `sourceObjectId` is canonical.
   */
  readonly sourceOf?: (operand: string) => string | undefined;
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
      const helpers = cursor.helpers ?? [];
      if (
        uses.length > 0 &&
        helpers.length >= PLOT_MAX_HELPERS &&
        !helpers.some((entry) => entry.personaId === action.personaId)
      )
        return refuse(
          "helpers-full",
          `${plot.name} already has ${PLOT_MAX_HELPERS} helpers, the most a plot may have.`,
        );
      return {
        action: "plot-allow",
        personaId,
        plotId: plot.id,
        helperPersonaId: action.personaId,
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
      if (action.kind === "plot-fill")
        return fill(
          policy,
          state,
          plot,
          personaId,
          visitor.sourceOf === undefined
            ? action.sourceObjectId
            : visitor.sourceOf(action.sourceObjectId),
        );
      const { quantity } = action;
      if (!Number.isSafeInteger(quantity) || quantity <= 0)
        return refuse("invalid-quantity", "Give a whole number of at least one.");
      return action.kind === "plot-water"
        ? water(policy, state, plot, personaId, quantity)
        : harvest(state, plot, cursor, personaId, quantity);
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
  state: WorldState,
  plot: PlotDeclaration,
  key: "waterObjectId" | "foodObjectId",
) {
  return openPlotHolderInPlace(state, plot, key)
    ? undefined
    : refuse(
        "misplaced",
        `The ${key === "waterObjectId" ? "watering can" : "basket"} of ${plot.name} is not where it grows.`,
      );
}

/** The plant's growth integrated to `state.simulationTime`, or null when already settled there. */
function settledGrowth(policy: WorldBehaviorPolicy, state: WorldState, plantId: string) {
  const integrated = worldContinuousAt(state, policy, state.simulationTime).plants.find(
    (entry) => entry.objectId === plantId,
  );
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
  sourceObjectId: string | undefined,
): VisitorPlotFact | Refusal {
  const declared = policy.plots?.water;
  const source = sourceObjectId === undefined ? undefined : entityOf(state, sourceObjectId);
  if (
    declared === undefined ||
    sourceObjectId === undefined ||
    !declared.sources.includes(sourceObjectId) ||
    !active(source) ||
    source.resource?.kind !== "water"
  )
    return refuse("not-source", "That is not a well or barrel you can draw from.");
  const away = misplaced(state, plot, "waterObjectId");
  if (away !== undefined) return away;
  const can = entityOf(state, plot.waterObjectId!);
  if (!active(can) || !declared.vessels.some((vessel) => vessel.objectId === can.objectId))
    return refuse("not-vessel", `The watering can at ${plot.name} cannot be filled.`);
  if (source.containment?.containerId !== undefined || source.spaceId !== can.spaceId)
    return refuse("too-far", "You are too far from that to draw from it.");
  if (source.resource.quantity === 0) return refuse("empty", "There is no water left in that.");
  const room = vesselCapacity(policy, can.objectId) - can.resource!.quantity;
  if (room <= 0) return refuse("full", `The watering can at ${plot.name} is already full.`);
  return {
    action: "plot-fill",
    personaId,
    plotId: plot.id,
    fromObjectId: source.objectId,
    toObjectId: can.objectId,
    quantity: Math.min(source.resource.quantity, room),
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
): VisitorPlotFact | Refusal {
  const can = entityOf(state, plot.waterObjectId!);
  const away = misplaced(state, plot, "waterObjectId");
  if (away !== undefined) return away;
  if (!active(can) || can.resource?.kind !== "water" || can.resource.quantity < quantity)
    return refuse("short", `The watering can at ${plot.name} holds less than that.`);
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
): VisitorPlotFact | Refusal {
  if (cursor.fallow === true)
    return refuse("fallow", `${plot.name} is clear; there is nothing to harvest.`);
  const basket = entityOf(state, plot.foodObjectId!);
  const away = misplaced(state, plot, "foodObjectId");
  if (away !== undefined) return away;
  const source = entityOf(state, plot.plantId)!;
  if (source.resource?.kind !== "food" || source.resource.quantity < quantity)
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
    return refuse("full", `The basket at ${plot.name} cannot take that now.`);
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
          ...endPlotClaim(settled, fact.plotId, fact.plantId, fact.standing),
          revision: state.revision,
          simulationTime: state.simulationTime,
        });
      } catch (error) {
        return fail("standing", error instanceof Error ? error.message : "cannot end the claim");
      }
    }
    case "plot-allow": {
      if (cursor.holderPersonaId !== fact.personaId) fail("personaId", "not the holder");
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
    if (
      !Number.isSafeInteger(fact.quantity) ||
      fact.quantity <= 0 ||
      source?.resource === undefined ||
      source.resource.quantity < fact.quantity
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
  // The reducers read no actor from a plot event; its shape requires `actorId`.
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
  return next;
}
