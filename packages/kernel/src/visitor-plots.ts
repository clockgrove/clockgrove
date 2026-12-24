import {
  type ContainmentPayload,
  createWorldState,
  DomainValidationError,
  openPlotHolderInPlace,
  PLOT_MAX_HELPERS,
  PLOT_USES,
  type PlotDeclaration,
  type PlotHelper,
  type PlotState,
  type PlotUse,
  reduceWorldEvent,
  type VisitorPlotFact,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import {
  transferAvailablePath,
  transferBatchPath,
  wateredWetness,
  worldContinuousAt,
} from "./world.js";

/** What a visitor asks of an open plot ([plots](../../domain/docs/plots.md#open-plots-and-visitors)). */
export type VisitorPlotAction =
  | { readonly kind: "plot-claim"; readonly plotId: string }
  | {
      readonly kind: "plot-allow";
      readonly plotId: string;
      readonly personaId: string;
      readonly uses: readonly string[];
    }
  | { readonly kind: "plot-water"; readonly plotId: string; readonly quantity: number }
  | { readonly kind: "plot-harvest"; readonly plotId: string; readonly quantity: number }
  | { readonly kind: "plot-plant"; readonly plotId: string };

/** What a holder may let a visitor helper do: `PLOT_USES` without the growers' clear and plant. */
const VISITOR_USES: readonly PlotUse[] = PLOT_USES.filter(
  (use) => use === "harvest" || use === "water",
);

export interface PlotVisitor {
  readonly personaId: string;
  readonly spaceId: string;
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
  | "growing";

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
  const plant = plot === undefined ? undefined : entityOf(state, plot.plantId);
  const cursor = state.plots?.find((entry) => entry.plotId === action.plotId);
  if (plot === undefined || cursor === undefined || !active(plant))
    return refuse("unknown-plot", "There is no such plot.");
  if (plot.ownerActorId !== undefined)
    return refuse("not-open", `${plot.name} belongs to a grower.`);
  const { personaId } = visitor;
  const here = visitor.spaceId === plant.spaceId;
  const notHere = refuse("not-here", `You must be where ${plot.name} grows.`);
  switch (action.kind) {
    case "plot-claim":
      if (cursor.holderPersonaId !== undefined)
        return refuse("held", `${plot.name} already has a holder.`);
      if (state.plots!.some((entry) => entry.holderPersonaId === personaId))
        return refuse("has-plot", "You already hold a plot.");
      if (!here) return notHere;
      return { action: "plot-claim", personaId, plotId: plot.id };
    case "plot-allow": {
      if (cursor.holderPersonaId !== personaId)
        return refuse("not-holder", `You do not hold ${plot.name}.`);
      if (!isName(action.personaId) || action.personaId === personaId)
        return refuse("invalid-helper", "Name someone else to help you.");
      const uses = [...new Set(action.uses)].sort();
      if (!uses.every((use) => (VISITOR_USES as readonly string[]).includes(use)))
        return refuse("invalid-uses", "A helper may water, harvest or both.");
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
    case "plot-harvest": {
      const use: PlotUse = action.kind === "plot-water" ? "water" : "harvest";
      if (cursor.holderPersonaId === undefined)
        return refuse("not-allowed", `${plot.name} has no holder; claim it first.`);
      if (!allowed(cursor, personaId, use))
        return refuse(
          "not-allowed",
          `${plot.name} is held by someone who has not allowed you to ${use} it.`,
        );
      if (!here) return notHere;
      const { quantity } = action;
      if (!Number.isSafeInteger(quantity) || quantity <= 0)
        return refuse("invalid-quantity", "Give a whole number of at least one.");
      return use === "water"
        ? water(policy, state, plot, personaId, quantity)
        : harvest(state, plot, personaId, quantity);
    }
    case "plot-plant":
      if (cursor.holderPersonaId !== personaId)
        return refuse("not-holder", `Only the holder of ${plot.name} may plant it.`);
      if (!here) return notHere;
      return plantAgain(policy, state, plot, personaId);
  }
}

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

/**
 * Plant a spent crop again: one that holds no food and has no yielding stage left. Its growth
 * restarts at the first stage; the food it yields later is that stage's journaled yield.
 */
function plantAgain(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  plot: PlotDeclaration,
  personaId: string,
): VisitorPlotFact | Refusal {
  const stages = policy.ecology?.plants.find((entry) => entry.objectId === plot.plantId)?.stages;
  const entry = state.ecology?.plants.find((value) => value.objectId === plot.plantId);
  const food = entityOf(state, plot.plantId)?.resource?.quantity ?? 0;
  if (
    stages === undefined ||
    entry === undefined ||
    food > 0 ||
    stages.slice(entry.stage + 1).some((stage) => stage.yield !== undefined)
  )
    return refuse(
      "growing",
      `${plot.name} is still growing or holds food; plant it again once it is spent.`,
    );
  return {
    action: "plot-plant",
    personaId,
    plotId: plot.id,
    plantId: plot.plantId,
    growth: settledGrowth(policy, state, plot.plantId),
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

/** The same transfer checks as the kernel's `plot.harvest`, into the plot's basket. */
function harvest(
  state: WorldState,
  plot: PlotDeclaration,
  personaId: string,
  quantity: number,
): VisitorPlotFact | Refusal {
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
  return {
    action: "plot-harvest",
    personaId,
    plotId: plot.id,
    plantId: plot.plantId,
    toObjectId: basket.objectId,
    quantity,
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
  const decided = decide(policy, state, visitor, action);
  if ("ok" in decided) return decided;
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
  const cursor = state.plots?.find((entry) => entry.plotId === fact.plotId);
  if (cursor === undefined) fail("plotId", "unknown plot");
  const withPlot = (next: PlotState) =>
    createWorldState({
      ...state,
      plots: state.plots!.map((entry) => (entry === cursor ? next : entry)),
    });
  switch (fact.action) {
    case "plot-claim":
      if (cursor.holderPersonaId !== undefined) fail("plotId", "the plot already has a holder");
      if (state.plots!.some((entry) => entry.holderPersonaId === fact.personaId))
        fail("personaId", "already holds a plot");
      return withPlot({ ...cursor, holderPersonaId: fact.personaId });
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
    case "plot-plant": {
      if (cursor.holderPersonaId !== fact.personaId) fail("personaId", "not the holder");
      const food = entityOf(state, fact.plantId)?.resource?.quantity ?? 0;
      if (food > 0) fail("plantId", "the plant holds food");
      let next = state;
      try {
        if (fact.growth !== null)
          next = reduce(next, fact.personaId, fact.growth.integratedAt, {
            type: "growth.integrated",
            payload: fact.growth,
          } as Pick<WorldEvent, "type" | "payload">);
      } catch (error) {
        if (error instanceof DomainValidationError) fail("action", error.message);
        throw error;
      }
      const plants = next.ecology?.plants ?? [];
      if (!plants.some((entry) => entry.objectId === fact.plantId))
        fail("plantId", "not an ecology plant");
      try {
        return createWorldState({
          ...next,
          ecology: {
            ...next.ecology!,
            plants: plants.map((entry) =>
              entry.objectId === fact.plantId ? { ...entry, stage: 0, growingMs: 0n } : entry,
            ),
          },
          revision: state.revision,
          simulationTime: state.simulationTime,
        });
      } catch (error) {
        if (error instanceof DomainValidationError) fail("plantId", error.message);
        throw error;
      }
    }
    case "plot-water":
    case "plot-harvest": {
      const use: PlotUse = fact.action === "plot-water" ? "water" : "harvest";
      if (cursor.holderPersonaId === undefined) fail("plotId", "the plot has no holder");
      if (!allowed(cursor, fact.personaId, use)) fail("personaId", `not allowed to ${use}`);
      const holderId = fact.action === "plot-water" ? fact.fromObjectId : fact.toObjectId;
      const source = entityOf(
        state,
        fact.action === "plot-water" ? fact.fromObjectId : fact.plantId,
      );
      if (
        !Number.isSafeInteger(fact.quantity) ||
        fact.quantity <= 0 ||
        source?.resource === undefined ||
        source.resource.quantity < fact.quantity
      )
        fail("quantity", "insufficient quantity");
      if (entityOf(state, holderId) === undefined)
        fail(fact.action === "plot-water" ? "fromObjectId" : "toObjectId", "unknown holder");
      let next = state;
      try {
        if (fact.action === "plot-harvest") {
          next = reduce(next, fact.personaId, state.simulationTime, {
            type: "resource.transferred",
            payload: {
              fromObjectId: fact.plantId,
              toObjectId: fact.toObjectId,
              kind: "food",
              quantity: fact.quantity,
            },
          } as Pick<WorldEvent, "type" | "payload">);
        } else {
          if (fact.growth !== null)
            next = reduce(next, fact.personaId, fact.growth.integratedAt, {
              type: "growth.integrated",
              payload: fact.growth,
            } as Pick<WorldEvent, "type" | "payload">);
          // The reducer reads only the plot, plant, holder, quantity and wetness; `actorId` is
          // required by the event shape and never reaches the state.
          next = reduce(next, fact.personaId, next.simulationTime, {
            type: "plot.watered",
            payload: {
              plotId: fact.plotId,
              actorId: fact.personaId,
              fromObjectId: fact.fromObjectId,
              plantId: fact.plantId,
              quantity: fact.quantity,
              wetness: fact.wetness,
            },
          } as Pick<WorldEvent, "type" | "payload">);
        }
      } catch (error) {
        if (error instanceof DomainValidationError) fail("action", error.message);
        throw error;
      }
      return createWorldState({
        ...next,
        revision: state.revision,
        simulationTime: state.simulationTime,
      });
    }
  }
}
