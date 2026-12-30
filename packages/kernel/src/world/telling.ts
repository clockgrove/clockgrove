import {
  BELIEF_RELATIONS,
  type BeliefRelation,
  DEED_ID_PATTERN,
  decodeAttributionEnvelope,
  decodeDeedClaim,
  decodePlanClaim,
  isDeedKind,
} from "@clockgrove/contracts";
import {
  distanceFloor,
  entityIsActive,
  isCharacter,
  positionAt,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { holdsPlan, planIdOf } from "../cognition/beliefs.js";
import { invalid, type RegistrationResult } from "../execute/refusal.js";
import type { HandlerOutput } from "../execute/registry.js";
import { WORLD_OWNER } from "../reducers/world.js";
import { presentScope } from "../scopes.js";
import type { WorldCheckRegistry, WorldPrecondition } from "./checks.js";
import type {
  TeachPayload,
  TellPayload,
  WorldCommandRegistry,
  WorldContext,
  WorldHandlerExtra,
} from "./input.js";
import { immediateCommandResult } from "./results.js";

export function validateTeachPayload(payload: unknown): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const value = payload as Record<string, unknown>;
  for (const key of Object.keys(value))
    if (
      ![
        "schemaVersion",
        "recipientId",
        "subjectId",
        "relation",
        "placeId",
        "topic",
        "learningGoal",
        "evidence",
      ].includes(key)
    )
      invalid("payload");
  // A lesson is about what a thing does, never about what someone did.
  if (isDeedKind(value.relation)) invalid("payload.relation");
  validateTellPayload({
    schemaVersion: value.schemaVersion,
    recipientId: value.recipientId,
    subjectId: value.subjectId,
    relation: value.relation,
    ...(Object.hasOwn(value, "placeId") ? { placeId: value.placeId } : {}),
  });
  for (const key of ["topic", "learningGoal"] as const) {
    const text = value[key];
    if (typeof text !== "string" || text.length === 0 || text.length > 512 || text.trim() !== text)
      invalid(`payload.${key}`);
  }
  if (!Array.isArray(value.evidence) || value.evidence.length === 0 || value.evidence.length > 32)
    invalid("payload.evidence");
  for (const id of value.evidence as unknown[])
    if (typeof id !== "string" || id.length === 0 || id.length > 512 || id.trim() !== id)
      invalid("payload.evidence");
}

export const TELL_PRESENT = "social.tell-present";
export const TELL_SUBJECT = "social.tell-subject";

export function validateTellPayload(payload: unknown): void {
  try {
    canonicalSerialize(payload);
  } catch {
    invalid("payload");
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const value = payload as Record<string, unknown>;
  for (const member of Object.keys(value)) {
    if (
      ![
        "schemaVersion",
        "recipientId",
        "subjectId",
        "relation",
        "placeId",
        "deed",
        "plan",
      ].includes(member)
    )
      invalid("payload");
  }
  if (value.schemaVersion !== 1) invalid("payload.schemaVersion");
  const placed = value.relation === "is-at";
  if (placed !== Object.hasOwn(value, "placeId")) invalid("payload.placeId");
  for (const member of ["recipientId", "subjectId", ...(placed ? ["placeId"] : [])]) {
    const id = value[member];
    if (typeof id !== "string" || id.length === 0 || id.length > 512 || id.trim() !== id)
      invalid(`payload.${member}`);
  }
  if (value.relation === "plan") {
    if ("deed" in value) invalid("payload.deed");
    let plan;
    try {
      plan = decodePlanClaim(value.plan);
    } catch {
      invalid("payload.plan");
    }
    if (planIdOf(plan) !== value.subjectId) invalid("payload.subjectId");
    return;
  }
  if ("plan" in value) invalid("payload.plan");
  if (!isDeedKind(value.relation)) {
    if (!BELIEF_RELATIONS.includes(value.relation as BeliefRelation)) invalid("payload.relation");
    if (placed && value.placeId === value.subjectId) invalid("payload.placeId");
    if ("deed" in value) invalid("payload.deed");
    return;
  }
  if (!DEED_ID_PATTERN.test(value.subjectId as string)) invalid("payload.subjectId");
  try {
    decodeDeedClaim(value.deed);
  } catch {
    invalid("payload.deed");
  }
}

export function tellPresence({ state, input, command }: WorldPrecondition): string | undefined {
  const speaker = state.entities.find(
    (entity) => entity.objectId === input.attribution.effectiveActorId,
  );
  const { recipientId, deed, plan } = command.payload as TellPayload;
  const participant = (entity: WorldEntity | undefined): entity is WorldEntity =>
    isCharacter(entity) && (deed !== undefined || plan !== undefined || entity.actor !== undefined);
  if (!participant(speaker)) return "input.attribution";
  const recipient = state.entities.find((entity) => entity.objectId === recipientId);
  if (
    !participant(recipient) ||
    recipient === speaker ||
    recipient.spaceId !== speaker.spaceId ||
    recipient.pose.frameId !== speaker.pose.frameId ||
    recipient.pose.frameVersion !== speaker.pose.frameVersion
  )
    return "payload.recipientId";
  const position = (entity: WorldEntity) =>
    entity.movement?.status === "active"
      ? positionAt(entity.movement.segment, state.simulationTime)
      : entity.pose.coordinates;
  return distanceFloor(position(speaker), position(recipient)) <=
    (input.pack.pack.policy.utility?.perceptionRange ?? 0n)
    ? undefined
    : "payload.recipientId";
}

export function runTell(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, input } = context;
  const { recipientId, subjectId, relation, placeId, deed, plan } = context.payload as TellPayload;
  const placed = placeId === undefined ? {} : { placeId };
  if (context.command.type === "social.teach") {
    const { relation, topic, learningGoal, evidence } = context.payload as TeachPayload;
    context.emit({
      type: "social.taught",
      schemaVersion: 1,
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      partitionId: state.partitionId,
      simulationTime: state.simulationTime,
      attribution: decodeAttributionEnvelope(input.attribution),
      policyVersions: input.policies.policyVersions,
      payload: { recipientId, subjectId, relation, ...placed, topic, learningGoal, evidence },
    });
  } else {
    context.emit({
      type: "social.told",
      schemaVersion: 1,
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      partitionId: state.partitionId,
      simulationTime: state.simulationTime,
      attribution: decodeAttributionEnvelope(input.attribution),
      policyVersions: input.policies.policyVersions,
      payload: {
        recipientId,
        subjectId,
        relation,
        ...placed,
        ...(deed === undefined ? {} : { deed }),
        ...(plan === undefined ? {} : { plan }),
      },
    });
  }
  return immediateCommandResult(context);
}

export function registerTeaching(commands: WorldCommandRegistry): RegistrationResult {
  return commands.register({
    type: "social.teach",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    scope: presentScope,
    validatePayload: validateTeachPayload,
    handler: runTell,
  });
}

export function registerTelling(
  commands: WorldCommandRegistry,
  preconditions: WorldCheckRegistry<WorldPrecondition>,
): RegistrationResult {
  const tell = commands.register({
    type: "social.tell",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    scope: presentScope,
    validatePayload: validateTellPayload,
    handler: runTell,
  });
  const tellPresent = preconditions.register({
    name: TELL_PRESENT,
    version: 1,
    commands: ["social.tell", "social.teach"],
    check: tellPresence,
  });
  const tellSubject = preconditions.register({
    name: TELL_SUBJECT,
    version: 1,
    commands: ["social.tell", "social.teach"],
    check: ({ state, command, input }) => {
      const { subjectId, placeId, deed, plan } = command.payload as TellPayload;
      if (plan) {
        const speaker = input.attribution.effectiveActorId;
        return speaker &&
          input.planBeliefs?.some((belief) =>
            holdsPlan(belief, speaker, plan, state.simulationTime),
          )
          ? undefined
          : "payload.plan";
      }
      // The deed told of may be false, and what it was done to may be gone; it is not yet to come.
      if (deed !== undefined)
        return BigInt(deed.at) <= state.simulationTime ? undefined : "payload.deed.at";
      // News of another place is of things that are not here, which this one cannot look for.
      const present = (id: string) =>
        state.place !== undefined ||
        state.entities.some((entity) => entity.objectId === id && entityIsActive(entity));
      if (!present(subjectId)) return "payload.subjectId";
      return placeId === undefined || present(placeId) ? undefined : "payload.placeId";
    },
  });
  return [tell, tellPresent, tellSubject].find((result) => !result.ok) ?? { ok: true };
}
