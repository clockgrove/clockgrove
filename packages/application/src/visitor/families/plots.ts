import { sentenceName } from "@clockgrove/contracts";
import {
  type CommonsFact,
  PLOT_USES,
  type VisitorPlotFact,
  type VisitorTradeFact,
} from "@clockgrove/domain";
import {
  applyVisitorPlotFact,
  decideVisitorPlot,
  resolveVisitorParty,
  resolveVisitorSource,
  usableResource,
  type VisitorPlotAction,
  visitorGoods,
  visitorInView,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../act.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { plotResult } from "../goods-results.js";
import {
  already,
  namedApart,
  offer,
  offersFrom,
  type VisitorOffer,
  visitorSight,
} from "../offers.js";
import {
  decodeAction,
  fieldsOf,
  holdsOnly,
  isRecord,
  isStringArray,
  joined,
  termed,
} from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    plots: { readonly commons: VisitorPlotAction };
  }
}

const PLOT_ACTION_FIELDS: Readonly<Record<VisitorPlotAction["kind"], readonly string[]>> = {
  "plot-claim": ["plotId"],
  "plot-release": ["plotId"],
  "plot-allow": ["plotId", "personaId", "uses"],
  "plot-water": ["plotId", "quantity"],
  "plot-harvest": ["plotId", "quantity"],
  "plot-clear": ["plotId"],
  "plot-plant": ["plotId"],
  "plot-fill": ["plotId", "sourceObjectId"],
};

function plotField(field: string, value: unknown): boolean {
  if (field === "uses") return isStringArray(value);
  if (field === "quantity") return Number.isSafeInteger(value);
  return typeof value === "string";
}

/** Plot actions share `visitor.commons` with the commons actions; their kinds start `plot-`. */
export function isVisitorPlotAction(action: {
  readonly kind: string;
}): action is VisitorPlotAction {
  return Object.hasOwn(PLOT_ACTION_FIELDS, action.kind);
}

const PLOT_STANDINGS: readonly unknown[] = ["stays", "restarts"];
const PLOT_FACT_FIELDS: Readonly<Record<VisitorPlotFact["action"], readonly string[]>> = {
  "plot-claim": ["plotId"],
  "plot-release": ["plotId", "plantId", "standing", "growth"],
  "plot-allow": ["plotId", "helperPersonaId", "uses"],
  "plot-water": ["plotId", "plantId", "fromObjectId", "quantity", "wetness", "growth"],
  "plot-harvest": ["plotId", "plantId", "toObjectId", "quantity"],
  "plot-clear": ["plotId", "plantId", "growth"],
  "plot-plant": ["plotId", "plantId", "growth"],
  "plot-fill": ["plotId", "fromObjectId", "toObjectId", "quantity"],
};

/** The bigint fields of a plot fact's `growth.integrated` payload. */
const GROWTH_BIGINTS = ["growingMs", "wetnessRemainder", "integratedAt"] as const;

/**
 * A visitor fact as its `visitor.commons` payload records it: journal payloads hold no bigint, so a
 * watering's, clearing's, planting's or release's `growth` carries its bigint fields as decimal strings. `replayCommons`
 * restores them.
 */
export function recordedVisitorFact(
  fact: CommonsFact | VisitorPlotFact | VisitorTradeFact,
): CommonsFact | VisitorPlotFact | VisitorTradeFact | Record<string, unknown> {
  if (!("growth" in fact) || fact.growth === null) return fact;
  const growth: Record<string, unknown> = { ...fact.growth };
  for (const field of GROWTH_BIGINTS) growth[field] = String(growth[field]);
  return { ...fact, growth };
}

function restoredGrowth(growth: Record<string, unknown>): Record<string, unknown> | undefined {
  const restored: Record<string, unknown> = { ...growth };
  for (const field of GROWTH_BIGINTS) {
    const value = growth[field];
    if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) return undefined;
    restored[field] = BigInt(value);
  }
  return restored;
}

function plotFact(record: unknown): VisitorPlotFact | undefined {
  if (!isRecord(record)) return undefined;
  const { action } = record;
  const fields = fieldsOf(PLOT_FACT_FIELDS, action);
  // A harvest names the seed it yielded only when it yielded some.
  const seeds = action === "plot-harvest" && "seeds" in record;
  const stand = action === "plot-release";
  if (
    fields &&
    typeof record.personaId === "string" &&
    Object.keys(record).length ===
      fields.length + (seeds || stand ? 3 : 2) + ("term" in record ? 1 : 0) &&
    termed(record) &&
    (!seeds || Number.isSafeInteger(record.seeds)) &&
    (!stand || record.offersStand === true) &&
    fields.every((field) =>
      field === "growth"
        ? record.growth === null ||
          (typeof record.growth === "object" &&
            !Array.isArray(record.growth) &&
            Object.getPrototypeOf(record.growth) === Object.prototype)
        : field === "wetness"
          ? Number.isSafeInteger(record.wetness)
          : field === "standing"
            ? PLOT_STANDINGS.includes(record.standing)
            : plotField(field, record[field]),
    )
  ) {
    if (!fields.includes("growth") || record.growth === null)
      return record as unknown as VisitorPlotFact;
    const growth = restoredGrowth(record.growth as Record<string, unknown>);
    return growth && ({ ...record, growth } as unknown as VisitorPlotFact);
  }
  return undefined;
}

/** A grower asked to help on an open plot, named by its actor id. */
function helperFact(record: unknown): VisitorPlotFact | undefined {
  return isRecord(record) &&
    record.action === "plot-allow" &&
    Object.keys(record).length === ("term" in record ? 6 : 5) &&
    termed(record) &&
    typeof record.personaId === "string" &&
    plotField("plotId", record.plotId) &&
    plotField("helperActorId", record.helperActorId) &&
    plotField("uses", record.uses)
    ? (record as unknown as VisitorPlotFact)
    : undefined;
}

/** The visitor as the plot rules read them, naming a water source or a grower by the handle they know it by. */
function visitorOnPlots(act: VisitorAct) {
  const { policy, current, personaId, spaceId } = act;
  return {
    personaId,
    spaceId,
    equipment: (id: string) => {
      const seen = visitorInView(policy, current, act, spaceId)?.get(id);
      return (
        seen &&
        namedApart(
          policy,
          act,
          id,
          visitorSight(policy, act.state, act).lit,
          seen.held,
          seen.entity,
        )?.item
      );
    },
    sourceOf: (operand: string) => resolveVisitorSource(policy, current, act, operand),
    partyOf: (operand: string) => resolveVisitorParty(policy, current, act, operand),
  };
}

export const plotsFamily: VisitorFamily<"plots"> = {
  id: "plots",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  decode({ payload }) {
    if (!holdsOnly(payload, "action")) return undefined;
    const commons = decodeAction<VisitorPlotAction>(PLOT_ACTION_FIELDS, payload.action, plotField);
    return commons && joined({ commons });
  },
  offers: offersFrom((scene) => {
    const { act, behavior, state, people, things, personaId } = scene;
    if (!behavior.plots?.entries.length) return [];
    const perceived = new Map<string, (typeof scene.perceived)[number]["item"]>(
      scene.perceived.map(({ objectId, item }) => [objectId, item]),
    );
    const equipment = (id: string) => perceived.get(id);
    const visitor = { ...visitorOnPlots(act), equipment };
    const allowed = (action: VisitorPlotAction) =>
      decideVisitorPlot(behavior, state, visitor, action).ok;
    const open = (action: VisitorPlotAction, says: string, told: VisitorOffer["act"]) =>
      allowed(action) ? [offer(told, says, VISITOR_COMMONS, { action })] : [];
    const quantityOf = (objectId: string | undefined) =>
      usableResource(
        state,
        state.entities.find((entry) => entry.objectId === objectId),
      )?.quantity ?? 0;
    // Whoever may be asked to help: the other visitors here, and the growers this one can name.
    const others = [
      ...people
        .filter(({ id }) => id !== personaId)
        .map(({ id, name }) => ({ id, name, helperId: id })),
      ...things
        .filter(({ entity }) => entity.actor)
        .map(({ id, name, objectId }) => ({ id, name, helperId: String(objectId) })),
    ];
    return behavior.plots.entries.flatMap((plot) => {
      const { id: plotId, name } = plot;
      const vessel = equipment(plot.waterObjectId!);
      const container = equipment(plot.foodObjectId!);
      const some = (
        kind: "plot-water" | "plot-harvest",
        most: number,
        says: string,
        amount: string,
      ) => {
        const act = { kind, plotId };
        // What there is and what there is room for bound the most; the rest is the same for one.
        return most < 1 || !allowed({ ...act, quantity: 1 })
          ? []
          : [
              offer(
                act,
                says,
                VISITOR_COMMONS,
                { action: act },
                {
                  quantity: {
                    kind: "amount",
                    omitted: kind === "plot-water" ? "most" : "one",
                    label: kind === "plot-water" ? "water" : "harvested",
                    says: amount,
                    most,
                  },
                },
              ),
            ];
      };
      const simple = (
        kind: "plot-claim" | "plot-release" | "plot-clear" | "plot-plant",
        says: string,
      ) => open({ kind, plotId }, `${says} ${name}`, { kind, plotId });
      const cursor = state.plots?.find((entry) => entry.plotId === plotId);
      const helpers = [
        ...(cursor?.helpers ?? []).map((helper) => helper.personaId),
        ...(cursor?.grants ?? []).map((grant) => String(grant.actorId)),
      ];
      const seeds = cursor?.seeds ?? 0;
      const harvest = Math.min(
        quantityOf(plot.plantId),
        Number.MAX_SAFE_INTEGER - quantityOf(plot.foodObjectId),
        // Each unit's seed must fit the plot's store.
        plot.seedsPerFood
          ? Math.floor((Number.MAX_SAFE_INTEGER - seeds) / plot.seedsPerFood)
          : Number.MAX_SAFE_INTEGER,
      );
      const claim = simple("plot-claim", "claim");
      const release = simple("plot-release", "give up");
      return [
        ...claim,
        ...release,
        ...(scene.words && claim.length
          ? [
              already(
                { kind: "plot-release", plotId },
                `give up ${name}`,
                VISITOR_COMMONS,
                "You do not hold that plot.",
              ),
            ]
          : []),
        ...(scene.words && release.length
          ? [
              already(
                { kind: "plot-claim", plotId },
                `claim ${name}`,
                VISITOR_COMMONS,
                "You already hold that plot.",
              ),
            ]
          : []),
        ...some(
          "plot-water",
          quantityOf(plot.waterObjectId),
          `water ${name} from ${vessel ? sentenceName(vessel) : "its vessel"}`,
          "how much water they pour",
        ),
        ...some(
          "plot-harvest",
          harvest,
          `harvest ${name}${container ? ` into ${sentenceName(container)}` : ""}`,
          "how much they harvest",
        ),
        ...simple("plot-clear", "clear the spent crop from"),
        ...simple("plot-plant", "plant"),
        ...(behavior.plots?.water?.sources ?? []).flatMap((objectId) => {
          const source = things.find((thing) => thing.objectId === objectId);
          return source
            ? open(
                { kind: "plot-fill", plotId, sourceObjectId: source.id },
                `fill ${vessel ? sentenceName(vessel) : "the vessel"} of ${name} from ${sentenceName(source.item)}`,
                { kind: "plot-fill", plotId, sourceObjectId: source.id },
              )
            : [];
        }),
        ...others.flatMap(({ id, name: person, helperId }) => {
          // A grower is asked only for what it is willing to do.
          const willing = PLOT_USES.filter((use) =>
            allowed({ kind: "plot-allow", plotId, personaId: id, uses: [use] }),
          );
          return [
            ...(willing.length > 0
              ? [
                  offer(
                    { kind: "plot-allow", plotId, personaId: id },
                    `let ${person} do some things on ${name}, and nothing else there`,
                    VISITOR_COMMONS,
                    { action: { kind: "plot-allow", plotId, personaId: id } },
                    {
                      uses: {
                        kind: "some",
                        says: `which of ${willing.join(", ")} they may do`,
                        of: willing.map((use) => ({
                          value: use,
                          asks: `By the action, may ${person} ${use} there?`,
                        })),
                      },
                    },
                  ),
                ]
              : []),
            ...(helpers.includes(helperId)
              ? open(
                  { kind: "plot-allow", plotId, personaId: id, uses: [] },
                  `stop letting ${person} help with ${name}`,
                  { kind: "plot-allow", plotId, personaId: id, uses: "" },
                )
              : scene.words && willing.length
                ? [
                    already(
                      { kind: "plot-allow", plotId, personaId: id, uses: "" },
                      `stop letting ${person} help with ${name}`,
                      VISITOR_COMMONS,
                      "They do not have permission.",
                    ),
                  ]
                : []),
          ];
        }),
      ];
    });
  }),
  reads: ({ payload }, { behavior, world, personaId }) =>
    visitorGoods(behavior, world, personaId, payload.action as VisitorPlotAction),
  // Plot actions need no commons policy or role: any joined visitor may farm an open plot.
  run(act, { commons }) {
    const decision = decideVisitorPlot(
      act.behavior.policy,
      act.state,
      visitorOnPlots(act),
      commons,
    );
    if (!decision.ok) return recordFact(act, decision);
    return recordFact(
      act,
      { ...decision, fact: recordedVisitorFact(decision.fact) },
      { receipt: { actText: plotResult(act, decision.fact) } },
    );
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(
        state,
        payload,
        (record) => plotFact(record) ?? helperFact(record),
        applyVisitorPlotFact,
      ),
  },
};
