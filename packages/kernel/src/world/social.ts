import { decodeAttributionEnvelope, type ObjectId, type SimTimeMs } from "@clockgrove/contracts";
import {
  distanceFloor,
  entityIsActive,
  fixedPoint,
  type MovementRecord,
  sameCoordinates,
  type WorldPromise,
  type WorldState,
} from "@clockgrove/domain";
import { invalid, RefusalSignal, type RegistrationResult, refusal } from "../execute/refusal.js";
import type { HandlerOutput } from "../execute/registry.js";
import { WORLD_OWNER } from "../reducers/world.js";
import { presentScope } from "../scopes.js";
import { movementIdFor } from "../spatial/movement.js";
import { actorPosition } from "../systems/utility/index.js";
import type {
  DemonstratePayload,
  LeadPayload,
  RefusePayload,
  WorldCommandRegistry,
  WorldContext,
  WorldHandlerExtra,
  WorldKernelResult,
} from "./input.js";
import { MAX_TIME } from "./limits.js";
import { executeWorldKernel } from "./nested.js";
import { immediateCommandResult } from "./results.js";

/** The invitation whose perception a command needs. Payload validation still belongs to the handler. */
// package-export
export function leadInvitation(type: string, fields: unknown) {
  if (
    !["social.lead", "social.follow", "social.refuse"].includes(type) ||
    fields === null ||
    typeof fields !== "object" ||
    !("guideId" in fields) ||
    typeof fields.guideId !== "string" ||
    fields.guideId.length > 512 ||
    !("invitationId" in fields) ||
    typeof fields.invitationId !== "string" ||
    fields.invitationId.length > 512
  )
    return undefined;
  return { guideId: fields.guideId, invitationId: fields.invitationId };
}

export function validateLeadPayload(payload: unknown): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const fields = payload as Record<string, unknown>;
  const keys = Object.hasOwn(fields, "recipientId")
    ? ["recipientId", "destinationId"]
    : ["guideId", "invitationId"];
  if (Object.keys(fields).some((key) => key !== "schemaVersion" && !keys.includes(key)))
    invalid("payload");
  if (fields.schemaVersion !== 1) invalid("payload.schemaVersion");
  for (const key of keys) {
    const id = fields[key];
    if (typeof id !== "string" || !id.length || id.length > 512 || id.trim() !== id)
      invalid(`payload.${key}`);
  }
}

export function socialChoicePayload(payload: unknown, keys: readonly string[]): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const fields = payload as Record<string, unknown>;
  if (Object.keys(fields).some((key) => key !== "schemaVersion" && !keys.includes(key)))
    invalid("payload");
  if (fields.schemaVersion !== 1) invalid("payload.schemaVersion");
  for (const key of keys) {
    const value = fields[key];
    if (
      typeof value !== "string" ||
      !value.length ||
      value.length > 512 ||
      value.trim() !== value ||
      (key === "reason" && value.includes("\u0000"))
    )
      invalid(`payload.${key}`);
  }
}

function socialChoiceEvent(context: WorldContext) {
  return {
    schemaVersion: 1 as const,
    tenantId: context.state.tenantId,
    worldId: context.state.worldId,
    timelineId: context.state.timelineId,
    partitionId: context.state.partitionId,
    simulationTime: context.state.simulationTime,
    attribution: decodeAttributionEnvelope(context.input.attribution),
    policyVersions: context.input.policies.policyVersions,
  };
}

export function runPromise(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, command, input } = context;
  const actor = state.entities.find(
    (entity) => entity.objectId === input.attribution.effectiveActorId,
  );
  if (actor?.actor === undefined || !entityIsActive(actor))
    throw new RefusalSignal(refusal("precondition-failed", "input.attribution"));
  const fields = context.payload as {
    recipientId?: string;
    text?: string;
    deadline?: SimTimeMs;
    promiseId?: string;
  };
  let promise: WorldPromise;
  if (command.type === "social.promise") {
    const recipient = state.entities.find((entity) => entity.objectId === fields.recipientId);
    if (recipient?.actor === undefined || !entityIsActive(recipient) || recipient === actor)
      throw new RefusalSignal(refusal("precondition-failed", "payload.recipientId"));
    if (fields.deadline! <= state.simulationTime)
      throw new RefusalSignal(refusal("precondition-failed", "payload.deadline"));
    if (state.promises?.some((p) => p.promiseId === command.commandId))
      throw new RefusalSignal(refusal("precondition-failed", "command.commandId"));
    promise = {
      promiseId: command.commandId,
      promisorId: actor.objectId,
      recipientId: recipient.objectId,
      text: fields.text!,
      createdAt: state.simulationTime,
      deadline: fields.deadline!,
    };
  } else {
    const pending = state.promises?.find((p) => p.promiseId === fields.promiseId);
    if (
      pending === undefined ||
      pending.promisorId !== actor.objectId ||
      // The world itself keeps a promised act, at its time.
      (pending.task !== undefined && command.type === "social.promise-keep") ||
      pending.deadline <= state.simulationTime
    )
      throw new RefusalSignal(refusal("precondition-failed", "payload.promiseId"));
    promise = pending;
  }
  context.emit({
    ...socialChoiceEvent(context),
    type:
      command.type === "social.promise"
        ? "social.promised"
        : command.type === "social.promise-keep"
          ? "social.promise-kept"
          : "social.promise-broken",
    payload: promise,
  });
  return immediateCommandResult(context);
}

export function validatePromisePayload(type: string, payload: unknown): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const fields = payload as Record<string, unknown>;
  const keys =
    type === "social.promise"
      ? ["schemaVersion", "recipientId", "text", "deadline"]
      : ["schemaVersion", "promiseId"];
  if (
    fields.schemaVersion !== 1 ||
    Object.keys(fields).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(fields, key))
  )
    invalid("payload");
  for (const key of keys.filter((key) => key !== "schemaVersion" && key !== "deadline")) {
    const value = fields[key];
    if (
      typeof value !== "string" ||
      !value.length ||
      value.trim() !== value ||
      value.includes("\u0000") ||
      !value.isWellFormed() ||
      (key === "text" && value.length > 512)
    )
      invalid(`payload.${key}`);
  }
  if (
    type === "social.promise" &&
    (typeof fields.deadline !== "bigint" || fields.deadline < 0n || fields.deadline > MAX_TIME)
  )
    invalid("payload.deadline");
}

export function runWait(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const actor = context.state.entities.find(
    (entity) => entity.objectId === context.input.attribution.effectiveActorId,
  );
  if (actor?.actor === undefined || !entityIsActive(actor))
    throw new RefusalSignal(refusal("precondition-failed", "input.attribution"));
  if (actor.movement?.status === "active")
    throw new RefusalSignal(refusal("precondition-failed", "actor.movement"));
  context.emit({ ...socialChoiceEvent(context), type: "social.waited", payload: {} });
  return immediateCommandResult(context);
}

export function runLead(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { input, command, state } = context;
  const fields = context.payload as LeadPayload;
  const actor = state.entities.find(
    (entity) => entity.objectId === input.attribution.effectiveActorId,
  );
  const offer = "recipientId" in fields;
  const partnerId = offer ? fields.recipientId : fields.guideId;
  const partner = state.entities.find((entity) => entity.objectId === partnerId);
  if (actor?.actor === undefined || !entityIsActive(actor))
    throw new RefusalSignal(refusal("precondition-failed", "input.attribution"));
  if (
    partner?.actor === undefined ||
    !entityIsActive(partner) ||
    partner === actor ||
    actor.spaceId !== partner.spaceId ||
    actor.pose.frameId !== partner.pose.frameId ||
    actor.pose.frameVersion !== partner.pose.frameVersion ||
    distanceFloor(
      actorPosition(actor, state.simulationTime),
      actorPosition(partner, state.simulationTime),
    ) > (input.pack.pack.policy.utility?.perceptionRange ?? 0n)
  )
    throw new RefusalSignal(
      refusal("precondition-failed", offer ? "payload.recipientId" : "payload.guideId"),
    );
  let destination: MovementRecord["destination"];
  let endpoint: readonly bigint[];
  let speed: MovementRecord["segment"]["speed"]["unitsPerSecond"];
  if (offer) {
    const target = state.entities.find((entity) => entity.objectId === fields.destinationId);
    if (
      !target ||
      !entityIsActive(target) ||
      target.spaceId !== actor.spaceId ||
      target.pose.frameId !== actor.pose.frameId ||
      target.pose.frameVersion !== actor.pose.frameVersion
    )
      throw new RefusalSignal(refusal("precondition-failed", "payload.destinationId"));
    const pace = input.pack.pack.policy.utility?.unitsPerSecond;
    if (pace === undefined)
      throw new RefusalSignal(refusal("precondition-failed", "pack.policy.utility"));
    speed = fixedPoint(pace);
    endpoint = actorPosition(target, state.simulationTime);
    destination = {
      kind: "pose",
      pose: {
        frameId: target.pose.frameId,
        frameVersion: target.pose.frameVersion,
        coordinates: endpoint.map(fixedPoint),
      },
    };
  } else {
    const witness = input.witnessedLead;
    if (
      witness?.guideId !== partnerId ||
      witness.recipientId !== actor.objectId ||
      witness.invitationId !== fields.invitationId ||
      partner.movement?.status !== "active" ||
      partner.movement.movementId !== witness.movementId
    )
      throw new RefusalSignal(refusal("precondition-failed", "payload.invitationId"));
    if (command.type === "social.refuse") {
      context.emit({
        ...socialChoiceEvent(context),
        type: "social.refused",
        payload: {
          guideId: partnerId,
          invitationId: fields.invitationId,
          reason: (context.payload as RefusePayload).reason,
        },
      });
      return immediateCommandResult(context);
    }
    destination = partner.movement.destination;
    endpoint = partner.movement.segment.waypoints.at(-1)!;
    speed = partner.movement.segment.speed.unitsPerSecond;
  }
  // An actor may already be walking its own chosen route. Joining an invitation
  // never interrupts that movement or selects a new autonomous goal.
  const active = actor.movement?.status === "active" ? actor.movement : undefined;
  if (active && !sameCoordinates(active.segment.waypoints.at(-1)!, endpoint))
    throw new RefusalSignal(
      refusal("precondition-failed", offer ? "payload.destinationId" : "payload.invitationId"),
    );
  let started: WorldKernelResult | undefined;
  if (!active) {
    const walk = executeWorldKernel({
      ...input,
      partition: { ...input.partition, state },
      input: {
        kind: "command",
        command: {
          ...command,
          type: "movement.start",
          payload: {
            schemaVersion: 1,
            objectId: actor.objectId,
            destination,
            unitsPerSecond: speed,
            observeUntil: state.simulationTime,
          },
        },
      },
    });
    if (!walk.ok) throw new RefusalSignal(walk.error);
    started = walk.result;
  }
  const movementId = active?.movementId ?? movementIdFor(command.commandId);
  // The invitation or its acceptance is the command's first journal event. Its ordinary
  // movement follows only after all of the planner's preconditions have succeeded.
  const common = {
    schemaVersion: 1,
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    partitionId: state.partitionId,
    simulationTime: state.simulationTime,
    attribution: decodeAttributionEnvelope(input.attribution),
    policyVersions: input.policies.policyVersions,
  } as const;
  if (offer)
    context.emit({
      ...common,
      type: "social.lead-offered",
      payload: {
        recipientId: partnerId,
        destinationId: fields.destinationId,
        invitationId: command.commandId,
        movementId,
      },
    });
  else
    context.emit({
      ...common,
      type: "social.lead-followed",
      payload: {
        guideId: partnerId,
        invitationId: fields.invitationId,
        movementId,
      },
    });
  for (const event of started?.events ?? []) context.emit(event);
  return immediateCommandResult(context, started);
}

export function validateDemonstratePayload(payload: unknown): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const fields = payload as Record<string, unknown>;
  for (const key of Object.keys(fields))
    if (!["schemaVersion", "recipientId", "objectId", "kind"].includes(key)) invalid("payload");
  if (fields.schemaVersion !== 1) invalid("payload.schemaVersion");
  for (const key of ["recipientId", "objectId"] as const) {
    const id = fields[key];
    if (typeof id !== "string" || id.length === 0 || id.length > 512 || id.trim() !== id)
      invalid(`payload.${key}`);
  }
  if (fields.kind !== "food" && fields.kind !== "water") invalid("payload.kind");
}

export function runDemonstrate(
  context: WorldContext,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { input, command, state } = context;
  const { recipientId, objectId, kind } = context.payload as DemonstratePayload;
  const performer = state.entities.find(
    (entity) => entity.objectId === input.attribution.effectiveActorId,
  );
  if (performer?.actor === undefined || !entityIsActive(performer))
    throw new RefusalSignal(refusal("precondition-failed", "input.attribution"));
  const recipient = state.entities.find((entity) => entity.objectId === recipientId);
  if (recipient?.actor === undefined || !entityIsActive(recipient) || recipient === performer)
    throw new RefusalSignal(refusal("precondition-failed", "payload.recipientId"));

  const holder = state.entities.find((entity) => entity.objectId === objectId);
  if (
    holder === undefined ||
    !entityIsActive(holder) ||
    holder.spaceId !== performer.spaceId ||
    holder.pose.frameId !== performer.pose.frameId ||
    holder.pose.frameVersion !== performer.pose.frameVersion ||
    !sameCoordinates(
      actorPosition(performer, state.simulationTime),
      actorPosition(holder, state.simulationTime),
    )
  )
    throw new RefusalSignal(refusal("precondition-failed", "payload.objectId"));
  // The input may name the live world by its stand-in, which holds no things.
  const consume = executeWorldKernel({
    ...input,
    partition: { ...input.partition, state },
    input: {
      kind: "command",
      command: {
        ...command,
        type: "resource.consume",
        payload: {
          schemaVersion: 1,
          objectId: objectId as ObjectId,
          kind,
          quantity: 1,
          consumerId: performer.objectId,
        },
      },
    },
  });
  if (!consume.ok) throw new RefusalSignal(consume.error);
  const physical = consume.result.events.find((event) => event.type === "resource.consumed");
  if (physical === undefined) throw new Error("accepted demonstration has no consumption event");
  for (const event of consume.result.events) context.emit(event);
  context.emit({
    type: "social.demonstrated",
    schemaVersion: 1,
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    partitionId: state.partitionId,
    simulationTime: state.simulationTime,
    attribution: decodeAttributionEnvelope(input.attribution),
    policyVersions: input.policies.policyVersions,
    payload: { recipientId, objectId, kind, consumptionKernelEventId: physical.eventId },
  });
  return immediateCommandResult(context, consume.result);
}

/** The social commands other than those of `telling.ts`. */
export function registerSocialCommands(commands: WorldCommandRegistry): RegistrationResult {
  for (const [type, keys, handler] of [
    ["social.invite", ["recipientId", "destinationId"], runLead],
    ["social.follow", ["guideId", "invitationId"], runLead],
    ["social.refuse", ["guideId", "invitationId", "reason"], runLead],
    ["social.wait", [], runWait],
  ] as const) {
    const registered = commands.register({
      type,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: presentScope,
      validatePayload: (payload) => socialChoicePayload(payload, keys),
      handler,
    });
    if (!registered.ok) return registered;
  }
  for (const type of ["social.promise", "social.promise-keep", "social.promise-break"]) {
    const registered = commands.register({
      type,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: presentScope,
      validatePayload: (payload) => validatePromisePayload(type, payload),
      handler: runPromise,
    });
    if (!registered.ok) return registered;
  }
  const lead = commands.register({
    type: "social.lead",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    scope: presentScope,
    validatePayload: validateLeadPayload,
    handler: runLead,
  });
  const demonstrate = commands.register({
    type: "social.demonstrate",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    scope: presentScope,
    validatePayload: validateDemonstratePayload,
    handler: runDemonstrate,
  });
  return lead.ok ? demonstrate : lead;
}
