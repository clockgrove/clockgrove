import type { ObjectId } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { claimOn, endedClaims, tendedClaims, withClaims } from "../claims.js";
import { type CommonsStanding, createEmptyCommons, endCommonsClaim } from "../commons.js";
import { findEntity, withEntities } from "../entity-list.js";
import { declare } from "../events/declaration.js";
import { lapseOwnership } from "../ownership.js";
import {
  endPlotClaim,
  type PlotEventData,
  type PlotStanding,
  type PlotState,
  type PlotsPolicy,
  validatePlotState,
  validatePlots,
} from "../plots.js";
import type { SectionReducer, WorldSection } from "../section.js";
import {
  listPart,
  requireBasisPoints,
  requireEcology,
  requireEntity,
  validateOwnedPart,
} from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    plots: {
      policy: "plots";
      state: "plots";
      command: "plots";
      events: PlotEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** Optional owned plots over ecology plants ([plots](../../docs/plots.md)). */
    readonly plots?: PlotsPolicy;
  }
  interface WorldState {
    /** Present exactly when the policy declares `plots`, in policy order. */
    readonly plots?: readonly PlotState[];
  }
}

const reduce: SectionReducer<"plots"> = (state, event, advanced) => {
  switch (event.type) {
    case "plot.granted": {
      const payload = event.payload;
      const cursor = state.plots?.find((entry) => entry.plotId === payload.plotId);
      requireEntity(state, payload.granteeActorId);
      if (cursor === undefined || payload.granteeActorId === payload.actorId)
        throw new DomainValidationError("event.plotId", "invalid plot grant");
      const grants = cursor.grants.filter((entry) => entry.actorId !== payload.granteeActorId);
      if (payload.uses.length > 0)
        grants.push({ actorId: payload.granteeActorId, uses: payload.uses });
      grants.sort((left, right) =>
        left.actorId === right.actorId ? 0 : left.actorId < right.actorId ? -1 : 1,
      );
      const plots = state.plots!.map((entry) => (entry === cursor ? { ...entry, grants } : entry));
      validatePlotState(plots);
      return { ...advanced, plots };
    }
    case "plot.claimed": {
      const { plotId, actorId } = event.payload;
      const cursor = state.plots?.find((entry) => entry.plotId === plotId);
      requireEntity(state, actorId);
      if (cursor === undefined || cursor.holderPersonaId || cursor.holderActorId)
        throw new DomainValidationError("event.plotId", "invalid plot claim");
      const plots = state.plots!.map((entry) =>
        entry === cursor ? { ...entry, holderActorId: actorId } : entry,
      );
      validatePlotState(plots);
      return { ...advanced, plots };
    }
    case "claim.tended": {
      const { plotId, actorId, act, ...term } = event.payload;
      if (state.plots?.some((entry) => entry.plotId === plotId) !== true)
        throw new DomainValidationError("event.plotId", "invalid tended claim");
      const tended = { tendedAt: event.simulationTime, tendedBy: actorId, act };
      return withClaims(
        advanced,
        tendedClaims(state.claims, { place: "plot", id: plotId, ...tended }, term),
      );
    }
    case "plot.released":
    case "claim.lapsed": {
      const payload = event.payload;
      if (event.type === "claim.lapsed") {
        const lapsed = event.payload;
        const id =
          lapsed.place === "plot"
            ? lapsed.plotId
            : lapsed.place === "space"
              ? lapsed.spaceId
              : lapsed.objectId;
        const claim = claimOn(state, lapsed.place, id);
        if (
          claim === undefined ||
          claim.deadline > event.simulationTime ||
          claim.tendedAt !== lapsed.tendedAt ||
          claim.tendedBy !== lapsed.tendedBy ||
          claim.act !== lapsed.act
        )
          throw new DomainValidationError("event.payload", "only an untended claim lapses");
        if (lapsed.place === "thing") return lapseOwnership(advanced, id as ObjectId);
        if (lapsed.place === "space")
          return {
            ...withClaims(advanced, endedClaims(state.claims, "space", id)),
            commons: endCommonsClaim(
              state.commons ?? createEmptyCommons(),
              id,
              lapsed.standing as CommonsStanding,
            ),
          };
      }
      const { plotId, objectId, standing, lost } = payload as Extract<
        typeof payload,
        { plotId: string }
      >;
      const food = findEntity(state.entities, objectId)?.resource?.quantity;
      if ((lost?.quantity ?? 0) !== (standing === "restarts" ? (food ?? 0) : 0))
        throw new DomainValidationError("event.lost", "a restarted crop loses all its food");
      if (event.type === "claim.lapsed" && event.payload.place === "plot") {
        const plot = state.plots?.find((entry) => entry.plotId === plotId);
        const expected = plot?.holderPersonaId === undefined ? undefined : true;
        if (event.payload.offersStand !== expected)
          throw new DomainValidationError("event.offersStand", "expected for a visitor's plot");
      }
      const ended = endPlotClaim(advanced, plotId, objectId, standing as PlotStanding);
      validatePlotState(ended.plots);
      return ended;
    }
    case "plot.watered": {
      const payload = event.payload;
      const ecology = requireEcology(state);
      const plant = ecology.plants.find((entry) => entry.objectId === payload.plantId);
      const holder = requireEntity(state, payload.fromObjectId);
      if (
        state.plots?.some((entry) => entry.plotId === payload.plotId) !== true ||
        plant === undefined ||
        plant.integratedAt !== event.simulationTime
      )
        throw new DomainValidationError("event.plantId", "invalid plot watering");
      requireBasisPoints(payload.wetness, "event.wetness");
      if (payload.wetness < plant.wetness)
        throw new DomainValidationError("event.wetness", "watering cannot dry a plant");
      if (
        !Number.isSafeInteger(payload.quantity) ||
        payload.quantity <= 0 ||
        holder.resource?.kind !== "water" ||
        holder.resource.quantity < payload.quantity
      )
        throw new DomainValidationError("event.quantity", "expected held water units");
      return {
        ...advanced,
        plots: state.plots!.map((plot) =>
          plot.plotId === payload.plotId
            ? { ...plot, lastCropAct: { actorId: payload.actorId, act: "water" as const } }
            : plot,
        ),
        entities: withEntities(state.entities, [
          [
            holder.objectId,
            {
              ...holder,
              resource: {
                ...holder.resource!,
                quantity: holder.resource!.quantity - payload.quantity,
              },
            },
          ],
        ]),
        ecology: {
          ...ecology,
          plants: ecology.plants.map((entry) =>
            // At the cap the remainder clears, as `integrateNeedsWith` does at saturation.
            entry === plant
              ? {
                  ...entry,
                  wetness: payload.wetness,
                  ...(payload.wetness === 10000 ? { wetnessRemainder: 0n } : {}),
                }
              : entry,
          ),
        },
      };
    }
    case "plot.cleared":
    case "plot.planted":
    case "plot.seeds-gathered": {
      const payload = event.payload;
      const cursor = state.plots?.find((entry) => entry.plotId === payload.plotId);
      const ecology = requireEcology(state);
      const plant = ecology.plants.find((entry) => entry.objectId === payload.plantId);
      if (cursor === undefined || plant === undefined)
        throw new DomainValidationError("event.plotId", `invalid ${event.type}`);
      const { seeds = 0, fallow, ...rest } = cursor;
      const withPlot = (next: PlotState, plants = ecology.plants) => {
        const plots = state.plots!.map((entry) => (entry === cursor ? next : entry));
        validatePlotState(plots);
        return { ...advanced, plots, ecology: { ...ecology, plants } };
      };
      if (event.type === "plot.seeds-gathered") {
        const quantity = (payload as { quantity: number }).quantity;
        if (
          !Number.isSafeInteger(quantity) ||
          quantity <= 0 ||
          !Number.isSafeInteger(seeds + quantity)
        )
          throw new DomainValidationError("event.quantity", "expected gathered seed");
        return withPlot({ ...cursor, seeds: seeds + quantity });
      }
      if (event.type === "plot.cleared") {
        if (fallow === true || (requireEntity(state, payload.plantId).resource?.quantity ?? 0) > 0)
          throw new DomainValidationError("event.plotId", "only a planted, spent plot clears");
        return withPlot({
          ...cursor,
          fallow: true,
          lastCropAct: { actorId: payload.actorId, act: "clear" },
        });
      }
      if (fallow !== true || seeds < 1 || plant.integratedAt !== event.simulationTime)
        throw new DomainValidationError(
          "event.plotId",
          "only a settled, fallow plot with seed plants",
        );
      return withPlot(
        {
          ...rest,
          ...(seeds > 1 && { seeds: seeds - 1 }),
          lastCropAct: { actorId: payload.actorId, act: "plant" },
        },
        ecology.plants.map((entry) =>
          entry === plant ? { ...entry, stage: 0, growingMs: 0n } : entry,
        ),
      );
    }
  }
};

export const plotsSection: WorldSection<"plots"> = {
  id: "plots",
  policy: {
    plots: {
      order: 110,
      check: (policy, _, unread) =>
        validatePlots(policy.plots, policy.ecology, !unread.has("ecology")),
      decode: (value) => value as PlotsPolicy,
    },
  },
  state: {
    plots: {
      order: 60,
      check: (state) => validateOwnedPart(state.plots, validatePlotState),
      change: listPart("plots", validatePlotState, (r: PlotState) => r.plotId, 64, {
        neighbours: false,
      }),
      decode: (value) => value as readonly PlotState[],
    },
  },
  events: {
    "plot.granted": declare(1, ["payload", "actorId"], ["payload", "granteeActorId"], null),
    "plot.watered": {
      ...declare(1, ["payload", "actorId"], ["payload", "plantId"], null),
      feed: "resource",
    },
    "plot.cleared": declare(1, ["payload", "actorId"], ["payload", "plantId"], null),
    "plot.planted": declare(1, ["payload", "actorId"], ["payload", "plantId"], null),
    "plot.seeds-gathered": declare(1, ["payload", "actorId"], ["payload", "plantId"], null),
    "plot.claimed": declare(1, ["payload", "actorId"], ["payload", "objectId"], null),
    "plot.released": declare(1, ["payload", "actorId"], ["payload", "objectId"], null),
    "claim.tended": declare(1, ["payload", "actorId"], null, null),
    /** Nobody acts in a lapse; a commons space's lapse names the space and no object. */
    "claim.lapsed": declare(1, null, ["payload", "objectId"], null),
  },
  reduce,
};
