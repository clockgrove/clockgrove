import type { ObjectId } from "@clockgrove/contracts";
import {
  CONTAINMENT_COMMAND_TYPES,
  CONTAINMENT_PAYLOAD_SCHEMAS,
  type ContainmentCommandType,
  type ContainmentPayload,
  claimTerm,
  type PlotClaimPayload,
  WORLD_COMMAND_DEFINITIONS,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { invalid, type RegistrationResult } from "../execute/refusal.js";
import type { HandlerOutput } from "../execute/registry.js";
import { cancelSchedule, createScheduleQueue, upsertSchedule } from "../scheduler.js";
import { impossibleSelections } from "../selection.js";
import { dwellChanges, spentDwells } from "../spatial/dwell.js";
import { visitorFamilies } from "../visitor/registered.js";
import type { ActCheckRegistries, WorldAct, WorldActs } from "./acts.js";
import { boundaryExchangeActs } from "./boundary-exchange.js";
import type { WorldCheckRegistry, WorldInvariantSubject, WorldPrecondition } from "./checks.js";
import { TENDING_ACTS } from "./claims.js";
import { containerActs } from "./containers.js";
import { worldContinuousAt } from "./continuous.js";
import { WORLD_COMMAND_AUTHORITY_EVENTS } from "./events.js";
import { tradesEnding } from "./held-trades.js";
import type {
  WorldCommandRegistry,
  WorldContext,
  WorldHandlerExtra,
  WorldScheduleMutation,
} from "./input.js";
import { objectActs } from "./objects.js";
import { actorOf, ownershipActs } from "./ownership.js";
import { paymentActs } from "./payments.js";
import { isProcessCommandEvent } from "./processes.js";
import { purchaseActs } from "./purchases.js";
import { resourceActs } from "./resources.js";
import { physicalEmitter } from "./results.js";
import { decisionsOf } from "./schedules.js";
import { emitOccupantLocation, settleOccupant, shelterOccupancyChanges } from "./shelter.js";
import { surfaceActs } from "./surfaces.js";
import { transferAvailablePath, transferBatchPath, transferReferencePath } from "./transfers.js";
import { isWorkEvent } from "./work.js";

let collected:
  | {
      acts: ReadonlyMap<string, WorldAct>;
      checks: WorldActs["checks"];
      refuses: readonly NonNullable<WorldActs["refuses"]>[];
    }
  | undefined;

/** Every part's commands and checks. Order is each check's own field, never a part's place here. */
function containmentActs(): NonNullable<typeof collected> {
  if (collected !== undefined) return collected;
  const parts: readonly WorldActs[] = [
    boundaryExchangeActs,
    containerActs,
    objectActs,
    ownershipActs,
    paymentActs,
    purchaseActs,
    resourceActs,
    surfaceActs,
    ...visitorFamilies().flatMap(({ world }) => (world === undefined ? [] : [world])),
  ];
  const acts = new Map<string, WorldAct>();
  for (const type of CONTAINMENT_COMMAND_TYPES) {
    const given = parts.flatMap((part) => part.acts[type] ?? []);
    if (given.length !== 1) throw new Error(`${given.length} parts of the world run ${type}.`);
    acts.set(type, given[0]!);
  }
  const checks = parts
    .flatMap((part) => part.checks)
    .sort((left, right) => left.order - right.order);
  const shared = checks.find((check, index) => check.order === checks[index + 1]?.order);
  if (shared) throw new Error(`Two checks of the world's acts have the order ${shared.order}.`);
  const refuses = parts.flatMap((part) => part.refuses ?? []);
  collected = { acts, checks, refuses };
  return collected;
}

/**
 * The first plot, water, trade or transfer check an actor's own command fails. The scorer asks it
 * of each task; the act itself passes every precondition of its command (`commandRefusal`).
 */
export function ordinaryRefusal(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  type: string,
  payload: unknown,
  actorId: string,
): string | undefined {
  for (const refuses of containmentActs().refuses) {
    const path = refuses(state, policy, type, payload, actorId);
    if (path !== undefined) return path;
  }
  if (type !== "resource.transfer") return undefined;
  const transfer = payload as ContainmentPayload<"resource.transfer">;
  return (
    transferReferencePath(state, transfer) ??
    transferBatchPath(state, transfer) ??
    transferAvailablePath(state, transfer)
  );
}

export function runContainmentCommand(
  context: WorldContext,
  type: ContainmentCommandType = context.command.type as ContainmentCommandType,
  payload: ContainmentPayload = context.payload as ContainmentPayload,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, input } = context;
  const find = (id: string) => state.entities.find((entity) => entity.objectId === id)!;
  const emit = physicalEmitter(context);
  const reconcile = (after: WorldState, shelterId: string, placed = false): void => {
    const changes = shelterOccupancyChanges(
      state,
      after,
      shelterId,
      input.pack.pack.policy.utility !== undefined,
      placed,
    );
    const continuous = worldContinuousAt(
      state,
      input.pack.pack.policy,
      state.simulationTime,
      new Set(changes.map(({ occupant }) => occupant.objectId)),
    );
    for (const { occupant, locationId } of changes) {
      settleOccupant(state, continuous, emit, occupant);
      emitOccupantLocation(context, emit, occupant.objectId, locationId);
    }
  };
  const act = containmentActs().acts.get(type)!;
  // Record who actually acted. Replay cannot infer authority from a matching actor name,
  // and a process, trade or harvest can emit the same transfer as a voluntary handover.
  const handedBy =
    (type === "object.give" ||
      type === "resource.transfer" ||
      type === "amount.join" ||
      type === "containment.put" ||
      type === "containment.transfer") &&
    actorOf(state, input);
  act.run({
    context,
    state,
    input,
    type,
    payload,
    emit: handedBy ? (data) => emit({ ...data, handedBy }) : emit,
    find,
    reconcile,
  });
  // An act on a plot that the pack counts as tending starts its claim's clock again.
  const tending = TENDING_ACTS[type as keyof typeof TENDING_ACTS];
  const term =
    tending === undefined ? undefined : claimTerm(input.pack.pack.policy.plots?.claims, tending);
  if (tending !== undefined && term !== undefined) {
    const { plotId, actorId } = payload as PlotClaimPayload;
    emit({
      type: "claim.tended",
      payload: { plotId, actorId: actorId as ObjectId, act: tending, ...term },
    });
  }
  // An offer the command left without its goods ends with it. What the world does as time passes
  // ends one at the clock's next step, within its budget.
  if (payload === context.payload)
    for (const lapsed of tradesEnding(input.pack.pack.policy, context.workingState()))
      emit({ type: "trade.lapsed", payload: lapsed });
  const final = context.workingState();
  let schedules = createScheduleQueue(input.schedules);
  const mutations = [
    ...(act.dwellEvent === undefined
      ? []
      : dwellChanges(schedules, final, {
          type: act.dwellEvent,
          simulationTime: state.simulationTime,
          payload: payload,
        })),
    ...spentDwells(schedules, state, final).map(
      ({ id }) => ({ kind: "cancel", scheduleId: id }) as const,
    ),
  ];
  for (const change of mutations)
    if (change.kind === "cancel") schedules = cancelSchedule(schedules, change.scheduleId);
  // A retired target, or food consumed or moved away (by a transfer, a harvest, watering or a
  // settled trade), brings forward the decision of each actor whose selected action it was.
  const brought: WorldScheduleMutation[] = [];
  if (act.bringsDecisionsForward) {
    for (const objectId of impossibleSelections(final, new Set(), {
      policy: input.pack.pack.policy,
      time: state.simulationTime,
      learned: input.learnedCognition,
    })) {
      const queued = decisionsOf(schedules).find(
        (candidate) => candidate.payload.objectId === objectId,
      );
      if (queued === undefined || queued.dueAt <= state.simulationTime) continue;
      const next = Object.freeze({
        ...queued,
        dueAt: state.simulationTime,
        payload: Object.freeze({ ...queued.payload }),
        idempotencyKey: `${queued.id}:${state.simulationTime}`,
      });
      schedules = upsertSchedule(schedules, next);
      brought.push(
        Object.freeze({
          kind: "upsert",
          scheduleId: next.id,
          dueAt: next.dueAt,
          payload: next.payload,
          item: next,
        }),
      );
    }
  }
  return {
    scheduleMutations: [...(mutations as readonly WorldScheduleMutation[]), ...brought],
    projectionDelta: {
      schemaVersion: 1,
      partitionId: state.partitionId,
      fromRevision: state.revision,
      toRevision: final.revision,
      delta: final,
    },
    extra: {
      schedules,
      complete: true,
      stage: "scheduled",
      inputIdentity: "",
    },
  };
}

export function registerContainmentCommands(commands: WorldCommandRegistry): RegistrationResult {
  const { acts } = containmentActs();
  for (const type of CONTAINMENT_COMMAND_TYPES) {
    const registered = commands.register({
      type,
      version: 1,
      owner: type.startsWith("resource.") ? "clockgrove.resource" : "clockgrove.containment",
      expectedRevision: "required",
      scope: acts.get(type)!.scope,
      validatePayload: (payload) => {
        // Canonical checking also rejects accessors, explicit undefined and exotic objects.
        try {
          canonicalSerialize(payload);
        } catch {
          invalid("payload");
        }
        const parsed = CONTAINMENT_PAYLOAD_SCHEMAS[type].safeParse(payload);
        if (!parsed.success) {
          const path = parsed.error.issues[0]?.path.map(String).join(".");
          invalid(path ? `payload.${path}` : "payload");
        }
      },
      handler: runContainmentCommand,
    });
    if (!registered.ok) return registered;
  }
  return { ok: true };
}

export function registerContainmentChecks(
  preconditions: WorldCheckRegistry<WorldPrecondition>,
  invariants: WorldCheckRegistry<WorldInvariantSubject>,
): RegistrationResult {
  const { acts, checks } = containmentActs();
  const registries: ActCheckRegistries = {
    preconditions,
    invariants,
    registerPre: (name, check, commands = CONTAINMENT_COMMAND_TYPES) =>
      preconditions.register({ name, version: 1, commands, check }),
  };
  const authorityChecks = [
    ...CONTAINMENT_COMMAND_TYPES,
    ...new Set(WORLD_COMMAND_DEFINITIONS.map(({ type }) => type)),
  ].map((type) =>
    invariants.register({
      name: `resource.event-authority.${type}`,
      version: acts.get(type)?.emitsVersion ?? 1,
      commands: [type],
      check: ({ events }) => {
        const act = acts.get(type);
        const allowed = act?.emits ?? WORLD_COMMAND_AUTHORITY_EVENTS;
        const index = events.findIndex(
          (event, index) =>
            !allowed.includes(event.type) &&
            event.type !== "trade.lapsed" &&
            !(
              type !== "world.weather.set" &&
              act === undefined &&
              (isProcessCommandEvent(events, index) || isWorkEvent(events, index))
            ),
        );
        return index < 0 ? undefined : `events[${index}].type`;
      },
    }),
  );
  const results = [...authorityChecks, ...checks.flatMap(({ register }) => register(registries))];
  return results.find((result) => !result.ok) ?? { ok: true };
}
