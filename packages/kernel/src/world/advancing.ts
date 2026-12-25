import { decodeAttributionEnvelope } from "@clockgrove/contracts";
import type { WorldCommandType, WorldEvent, WorldState } from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { invalid, RefusalSignal, type RegistrationResult, refusal } from "../execute/refusal.js";
import type { CommandRegistration, HandlerOutput } from "../execute/registry.js";
import { WORLD_OWNER } from "../reducers/world.js";
import { createScheduleQueue } from "../scheduler.js";
import { dueChoiceScope, passingScope, timedScope } from "../scopes.js";
import type { ScheduledKernelInput } from "../transition.js";
import { FIRST_DUE_CHECK } from "./checks.js";
import { worldInputIdentity } from "./decoding.js";
import type {
  WorldCommand,
  WorldCommandPayload,
  WorldCommandRegistry,
  WorldContext,
  WorldHandlerExtra,
  WorldKernelInput,
} from "./input.js";
import {
  MAX_EVENTS_PER_CALL,
  MAX_INPUTS_PER_CALL,
  MAX_TIME,
  SCHEDULED_MAX_EVENTS,
} from "./limits.js";
import { runWorld } from "./running.js";
import { decisionsOf } from "./schedules.js";
import { livingActorsOf } from "./things.js";

function validateWorldPayload(payload: unknown, { state }: { readonly state: WorldState }): void {
  const value = payload as WorldCommandPayload;
  if (
    typeof value.targetTime !== "bigint" ||
    value.targetTime < state.simulationTime ||
    value.targetTime > MAX_TIME
  )
    invalid("payload.targetTime");
  if (value.lazy !== undefined && value.lazy !== true) invalid("payload.lazy");
  const actors = livingActorsOf(state);
  // Every plant is integrated wherever the actors are, so the smallest budget covers them too.
  const plantCount =
    (state.ecology?.plants.length ?? 0) + (state.ecology?.waterHolders?.length ?? 0);
  // With wellbeing every integration is a needs event plus a wellbeing event.
  const perActor = state.wellbeing === undefined ? 1 : 2;
  if (
    !Number.isSafeInteger(value.maxInputs) ||
    value.maxInputs < 1 ||
    value.maxInputs > MAX_INPUTS_PER_CALL
  )
    invalid("payload.maxInputs");
  if (
    !Number.isSafeInteger(value.maxEvents) ||
    value.maxEvents < perActor * actors.length + plantCount + 1 ||
    value.maxEvents > MAX_EVENTS_PER_CALL
  )
    invalid("payload.maxEvents");
}

/** `world.weather.set` v2 carries only the intensity: it applies at the command's own time. */
function validateWeatherV2(payload: unknown): void {
  const keys = Object.keys(payload as object)
    .sort()
    .join();
  if (keys !== "rainIntensity,schemaVersion") invalid("payload");
}

export function runWorldCommand(
  context: WorldContext,
  command = context.command as WorldCommand,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const attribution = decodeAttributionEnvelope(context.input.attribution);
  const state = context.state;
  // Version 2 has no budget fields: the command integrates every actor and plant once and emits one event.
  const payload =
    command.payload.schemaVersion === 2
      ? {
          ...command.payload,
          targetTime: state.simulationTime,
          maxInputs: 1,
          maxEvents:
            (state.wellbeing === undefined ? 1 : 2) * livingActorsOf(state).length +
            (state.ecology?.plants.length ?? 0) +
            (state.ecology?.waterHolders?.length ?? 0) +
            1,
        }
      : command.payload;
  return runWorld(context, {
    type: command.type,
    payload,
    inputIdentity: (random) =>
      worldInputIdentity(context.input, context.command as WorldCommand, attribution, random),
  });
}

/**
 * The accepted scheduled `world.decision`: exactly one `world.advance` step that stops after the
 * decision it was dispatched for. It refuses unless that decision is the first due, unchanged.
 */
export function runScheduledDecision(
  context: WorldContext,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const scheduled = (context.input.input as { scheduled: ScheduledKernelInput }).scheduled;
  const first = decisionsOf(createScheduleQueue(context.input.schedules))[0];
  if (first === undefined || first.id !== scheduled.scheduleId)
    throw new RefusalSignal(
      refusal("precondition-failed", "input.scheduled.scheduleId", `${FIRST_DUE_CHECK}@1`),
    );
  return runWorld(context, {
    type: "world.advance",
    payload: {
      schemaVersion: 1,
      targetTime: first.dueAt,
      maxInputs: 1,
      maxEvents: SCHEDULED_MAX_EVENTS,
    },
    inputIdentity: () => canonicalSerialize(scheduled),
    scheduled: { scheduleId: first.id, dueAt: first.dueAt },
  });
}

export function worldCommand(
  type: WorldCommandType,
  version: number,
  idempotentNoOp: boolean,
): CommandRegistration<WorldState, WorldKernelInput, WorldEvent, WorldHandlerExtra> {
  return {
    type,
    version,
    owner: WORLD_OWNER,
    expectedRevision: "continuation-or-optional",
    scope: type === "world.advance" ? passingScope : timedScope,
    idempotentNoOp,
    validatePayload: version === 2 ? validateWeatherV2 : validateWorldPayload,
    handler: runWorldCommand,
  };
}

export function registerScheduledDecision(scheduled: WorldCommandRegistry): RegistrationResult {
  return scheduled.register({
    type: "world.decision",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "none",
    scope: dueChoiceScope,
    // A decision that repeats the actor's selection journals no event.
    idempotentNoOp: true,
    validatePayload: (payload) => {
      const value = payload as Record<string, unknown>;
      const keys = Reflect.ownKeys(value);
      for (const key of ["schemaVersion", "objectId"])
        if (!keys.includes(key) || value[key] === undefined)
          invalid(`input.scheduled.payload.${key}`);
      const extra = keys.find((key) => key !== "schemaVersion" && key !== "objectId");
      if (extra !== undefined) invalid(`input.scheduled.payload.${String(extra)}`);
      if (value.schemaVersion !== 1) invalid("input.scheduled.payload.schemaVersion");
      if (typeof value.objectId !== "string" || value.objectId.length === 0)
        invalid("input.scheduled.payload.objectId");
    },
    handler: runScheduledDecision,
  });
}
