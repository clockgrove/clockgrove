import {
  constructActorAddress,
  decodeActorTargetBinding,
  decodeAttributionEnvelope,
  decodeCommandEnvelope,
  decodeOpaqueId,
  decodePrivacyCategory,
} from "@clockgrove/contracts";
import { canonicalBytes, simulationTimeMs } from "@clockgrove/kernel";

import {
  allowDecision,
  callerDecisionInputs,
  worldProvisioningCommandId,
} from "./authority-decision.js";
import { encodeCanonicalNode } from "./canonical-node.js";
import {
  JOURNAL_EVENT_REGISTRY,
  WORLD_GENESIS_CREATED,
  WORLD_PROJECTION_VERIFIED,
  WORLD_READY,
  WORLD_SEED_COMMAND_APPLIED,
} from "./event-registry.js";
import type { JournalExecuteRequest } from "./journal.js";
import { computePayloadHash, verifyJournalRequest } from "./journal-verification.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import type { BirthPartition } from "./world-birth.js";
import type { GenesisBirth } from "./world-provisioning-ports.js";

const ACTOR = "world-provisioning";

interface Step {
  readonly commandId: string;
  readonly commandType: string;
  readonly eventType: string;
  readonly payload: unknown;
}

/** The ID of the lifecycle event a birth step appends. */
export const lifecycleEventId = (stepId: string) =>
  decodeOpaqueId(`${worldProvisioningCommandId(stepId)}:event`, "EventId");

/** One lifecycle step as its own command with its one event. */
function lifecycleRequest(
  authorization: RuntimeAuthorizationContext,
  birth: GenesisBirth,
  partition: BirthPartition,
  step: Step,
): JournalExecuteRequest {
  return stepsRequest(authorization, birth, partition, step, [step]);
}

/**
 * One verified canonical journal command with one lifecycle event per step on the first space's stream. Every
 * identifier derives from the genesis command id, so a retried step presents identical bytes and the
 * journal replays its stored receipt instead of appending again.
 */
function stepsRequest(
  authorization: RuntimeAuthorizationContext,
  birth: GenesisBirth,
  partition: BirthPartition,
  step: Omit<Step, "eventType">,
  steps: readonly Step[],
): JournalExecuteRequest {
  const { tenantId, worldId, timelineId } = birth.world;
  const binding = decodeActorTargetBinding({
    tenantId,
    worldId,
    timelineId,
    kind: "world",
    id: worldId,
  });
  const attribution = {
    effectiveActorId: ACTOR,
    causalRootActionId: birth.genesisCommandId,
  };
  // Stage command IDs live in the trusted namespace, which runtime requests may not use.
  const commandId = worldProvisioningCommandId(step.commandId);
  const rawCommand = {
    schemaVersion: 2,
    commandId,
    type: step.commandType,
    target: constructActorAddress(binding),
    expected: {},
    issuedAt: birth.clock.wallEpoch,
    context: { version: 1, correlationId: birth.genesisCommandId, requestId: commandId },
    attribution,
    payload: step.payload,
  };
  const command = decodeCommandEnvelope<string, unknown>(rawCommand, binding, (payload) => payload);
  const route = {
    partitionId: decodeOpaqueId(partition.partitionId, "PartitionId"),
    spaceId: decodeOpaqueId(partition.spaceId, "SpaceId"),
    streamId: decodeOpaqueId(partition.streamId, "StreamId"),
  };
  // Each stage is its own command with its own minted decision. Provisioning runs with the
  // caller's trusted authorization context; its inputs are recorded as they are.
  const authorityDecision = allowDecision({
    tenantId: command.target.tenantId,
    worldId: command.target.worldId,
    timelineId: command.target.timelineId,
    commandId: command.commandId,
    attribution: command.attribution,
    inputs: {
      principalId: authorization.principalId,
      roles: [],
      grants: [],
      privacyCeiling: authorization.privacyCeiling,
      ...callerDecisionInputs(authorization),
    },
  });
  const request: JournalExecuteRequest = {
    authorization,
    command,
    commandBytes: canonicalBytes(rawCommand),
    route,
    authorityDecision,
    events: steps.map((each) => ({
      schemaVersion: 2,
      eventId: lifecycleEventId(each.commandId),
      type: each.eventType,
      ...route,
      simulationTime: simulationTimeMs(
        birth.authoringDeclarations?.openingRun === undefined
          ? birth.clock.epoch
          : birth.state.simulationTime,
      ),
      correlationId: decodeOpaqueId(birth.genesisCommandId, "CorrelationId"),
      attribution: decodeAttributionEnvelope({
        ...attribution,
        authorityDecisionId: authorityDecision.authorityDecisionId,
      }),
      policyVersions: {},
      privacyClass: decodePrivacyCategory("public_scene"),
      payloadHash: computePayloadHash(each.payload),
      payload: each.payload,
    })),
    dispatches: [],
    stableResult: { commandId, eventType: steps.at(-1)?.eventType },
    projectionDelta: null,
  };
  verifyJournalRequest(request, JOURNAL_EVENT_REGISTRY);
  return request;
}

function genesisStep(
  birth: GenesisBirth,
  partitions: readonly BirthPartition[],
  caseId: string,
): Step {
  return {
    commandId: birth.genesisCommandId,
    commandType: "CreateWorldGenesis",
    eventType: WORLD_GENESIS_CREATED,
    payload: {
      caseId,
      packId: birth.artifact.packId,
      packVersion: birth.artifact.version,
      contentHash: birth.artifact.contentHash,
      worldId: birth.world.worldId,
      timelineId: birth.world.timelineId,
      partitions: partitions.map((partition) => ({
        spaceId: partition.spaceId,
        partitionId: partition.partitionId,
        streamId: partition.streamId,
      })),
      seedCommands: birth.seedCommands.length,
      expectedSeedProjectionHash: birth.expectedSeedProjectionHash,
    },
  };
}

/** The recorded kernel events of one seed command, typed-node encoded inside a single lifecycle event. */
function seedCommandStep(birth: GenesisBirth, index: number): Step {
  const seed = birth.seedCommands[index];
  if (seed === undefined) throw new RangeError(`seed command ${index} does not exist`);
  const events = birth.events.filter(
    (event) =>
      typeof event === "object" &&
      event !== null &&
      "commandId" in event &&
      event.commandId === seed.commandId,
  );
  return {
    commandId: seed.commandId,
    commandType: seed.type,
    eventType: WORLD_SEED_COMMAND_APPLIED,
    payload: {
      key: seed.key,
      type: seed.type,
      version: seed.version,
      commandId: seed.commandId,
      eventCount: events.length,
      events: encodeCanonicalNode(events),
    },
  };
}

function projectionStep(birth: GenesisBirth, reconstructedHash: string): Step {
  return {
    commandId: `${birth.genesisCommandId}:projection-verified`,
    commandType: "VerifyWorldProjection",
    eventType: WORLD_PROJECTION_VERIFIED,
    payload: {
      expectedSeedProjectionHash: birth.expectedSeedProjectionHash,
      reconstructedSeedProjectionHash: reconstructedHash,
    },
  };
}

function readyStep(birth: GenesisBirth, installationId: string): Step {
  return {
    commandId: `${birth.genesisCommandId}:world-ready`,
    commandType: "MarkWorldReady",
    eventType: WORLD_READY,
    payload: {
      worldId: birth.world.worldId,
      timelineId: birth.world.timelineId,
      installationId,
      seedProjectionHash: birth.expectedSeedProjectionHash,
    },
  };
}

export const genesisCreatedRequest = (
  authorization: RuntimeAuthorizationContext,
  birth: GenesisBirth,
  partitions: readonly BirthPartition[],
  caseId: string,
  first: BirthPartition,
) => lifecycleRequest(authorization, birth, first, genesisStep(birth, partitions, caseId));

export const seedCommandAppliedRequest = (
  authorization: RuntimeAuthorizationContext,
  birth: GenesisBirth,
  first: BirthPartition,
  index: number,
) => lifecycleRequest(authorization, birth, first, seedCommandStep(birth, index));

export const projectionVerifiedRequest = (
  authorization: RuntimeAuthorizationContext,
  birth: GenesisBirth,
  first: BirthPartition,
  reconstructedHash: string,
) => lifecycleRequest(authorization, birth, first, projectionStep(birth, reconstructedHash));

export const worldReadyRequest = (
  authorization: RuntimeAuthorizationContext,
  birth: GenesisBirth,
  first: BirthPartition,
  installationId: string,
) => lifecycleRequest(authorization, birth, first, readyStep(birth, installationId));

/** A whole birth as one command: the events its stages append one by one, in their order. */
export function worldBornRequest(
  authorization: RuntimeAuthorizationContext,
  birth: GenesisBirth,
  partitions: readonly BirthPartition[],
  caseId: string,
  first: BirthPartition,
  installationId: string,
): JournalExecuteRequest {
  const genesis = genesisStep(birth, partitions, caseId);
  return stepsRequest(authorization, birth, first, genesis, [
    genesis,
    ...birth.seedCommands.map((_seed, index) => seedCommandStep(birth, index)),
    projectionStep(birth, birth.expectedSeedProjectionHash),
    readyStep(birth, installationId),
  ]);
}
