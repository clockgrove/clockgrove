import { decodeAttributionEnvelope, type EventId } from "@clockgrove/contracts";
import {
  type AuthoredAssetBinding,
  type AuthoredMove,
  type AuthoredPortal,
  type AuthoredRuleChange,
  type AuthoredSpaceChange,
  deriveComfort,
  type Holder,
  type InstalledSuccessorPolicy,
  reduceWorldEvent,
  type StructuralRelationshipChange,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
  withoutSealed,
} from "@clockgrove/domain";
import { RefusalSignal, refusal } from "../execute/refusal.js";
import type { HandlerOutput } from "../execute/registry.js";
import { upsertSchedule } from "../scheduler.js";
import { settleHarm } from "../visitor/harm.js";
import type { WorldContext, WorldHandlerExtra, WorldKernelResult } from "./input.js";
import { decisionSchedule } from "./schedules.js";

export function emitAuthoredChange(
  context: WorldContext,
  change:
    | { type: "space.authored"; payload: AuthoredSpaceChange }
    | { type: "policy.successor-referenced"; payload: InstalledSuccessorPolicy }
    | { type: "policy.successor-unreferenced"; payload: { slot: "lifecycle.successor" } }
    | { type: "entity.retyped"; payload: { object: WorldEntity } }
    | { type: "relationship.authored"; payload: StructuralRelationshipChange }
    | { type: "portal.authored"; payload: AuthoredPortal }
    | { type: "entity.relocated"; payload: AuthoredMove }
    | { type: "rule.authored"; payload: AuthoredRuleChange }
    | Pick<Extract<WorldEvent, { type: "resource.transferred" }>, "type" | "payload">
    | { type: "asset.bound" | "asset.rebound"; payload: AuthoredAssetBinding }
    | { type: "asset.unbound"; payload: { bindingId: string } }
    | { type: "object.created"; payload: { object: WorldEntity; quantityAdded: number } },
) {
  const { state, input } = context;
  context.emit({
    ...change,
    schemaVersion: 1,
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    partitionId: state.partitionId,
    simulationTime: state.simulationTime,
    attribution: input.attribution,
    policyVersions: input.policies.policyVersions,
  });
  if (change.type === "object.created" && change.payload.object.actor) {
    const object = change.payload.object;
    if (state.wellbeing) {
      const comfort = deriveComfort(object.actor!);
      if (comfort.comfort !== "comfortable")
        physicalEmitter(context)({
          type: "comfort.changed",
          payload: { objectId: object.objectId, ...comfort },
        });
    }
    const item = decisionSchedule(
      context.workingState(),
      change.payload.object.objectId,
      input.ids.next("ScheduleId"),
      state.simulationTime,
    );
    return immediateCommandResult(context, {
      schedules: upsertSchedule(input.schedules, item),
      scheduleMutations: [
        { kind: "upsert", scheduleId: item.id, dueAt: item.dueAt, payload: item.payload, item },
      ],
    });
  }
  return immediateCommandResult(context);
}

export function immediateCommandResult(
  context: WorldContext,
  physical?: Pick<WorldKernelResult, "schedules" | "scheduleMutations">,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, input } = context;
  const final = context.workingState();
  return {
    scheduleMutations: physical?.scheduleMutations ?? [],
    projectionDelta: {
      schemaVersion: 1,
      partitionId: state.partitionId,
      fromRevision: state.revision,
      toRevision: final.revision,
      delta: final,
    },
    extra: {
      schedules: physical?.schedules ?? input.schedules,
      complete: true,
      stage: "scheduled",
      inputIdentity: "",
    },
  };
}

export function physicalEmitter(context: WorldContext) {
  const { state, input } = context;
  return (data: {
    type: string;
    payload: unknown;
    handedBy?: Holder;
  }): "harm.consent" | undefined => {
    let event = {
      schemaVersion: 1,
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      partitionId: state.partitionId,
      simulationTime: state.simulationTime,
      attribution: decodeAttributionEnvelope(input.attribution),
      policyVersions: input.policies.policyVersions,
      ...data,
    } as WorldEvent;
    if (event.type === "resource.transferred" && state.plots) {
      const { fromObjectId } = event.payload;
      const plot = input.pack.pack.policy.plots?.entries.find((p) => p.plantId === fromObjectId);
      if (plot) event = { ...event, payload: { ...event.payload, plotId: plot.id } };
    }
    const map = input.search?.map;
    if (
      map?.playerNeeds?.harmSteps?.deepWater &&
      (event.type === "character.arrived" ||
        event.type === "lift.carried" ||
        (event.type === "place.arrived" && !input.crossing?.departure.fromDeepWater))
    ) {
      const criticalHealth = input.pack.pack.policy.wellbeing?.criticalHealth;
      const before = context.workingState();
      if (
        criticalHealth !== undefined &&
        before.elements?.water.some(
          ([space, depth]) => space === event.payload.spaceId && depth === "deep",
        )
      ) {
        // Arrival stages players at the threshold until their individual moves.
        // Preview the party in the receiving room without changing that replay order.
        const preview =
          event.type === "place.arrived"
            ? { ...event, payload: { ...event.payload, fromSpaceId: event.payload.spaceId } }
            : event;
        const water = settleHarm(
          reduceWorldEvent(before, preview),
          map,
          { kind: "deepWater", before },
          ("water-" + before.revision) as EventId,
          criticalHealth,
        );
        if (!water.ok) {
          if (event.type === "place.arrived") return "harm.consent";
          throw new RefusalSignal(
            refusal("precondition-failed", "payload.toSpaceId", "harm.consent"),
          );
        }
        if (water.changes.length) {
          context.emit({ ...event, waterHarm: { changes: water.changes, criticalHealth } });
          return undefined;
        }
      }
    }
    context.emit(event);
    return undefined;
  };
}

/** A result without the state each decision was captured from, which is the act's place on a place. */
export const withoutCaptured = (result: WorldKernelResult): unknown => ({
  ...result,
  ...(result.utilityInputs === undefined
    ? {}
    : { utilityInputs: result.utilityInputs.map(({ state: _state, ...captured }) => captured) }),
});

/** A state without what its players hold unseen or have sealed, for a record that is not theirs. */
export function withoutHoldings(state: WorldState): WorldState {
  const { privateHoldings, ...rest } = state;
  const games = state.games && withoutSealed(state.games);
  if (games !== state.games) return { ...rest, ...(games && { games }) };
  return privateHoldings === undefined ? state : rest;
}
