import {
  type BrowserScope,
  type CommandId,
  ContractDecodeError,
  decodeCanonicalNode,
  decodeObservationRequest,
  decodeOpaqueId,
  encodeCanonicalNode,
  nonNegativeInteger,
  record,
  type SpaceId,
  string,
} from "@clockgrove/contracts/client";
import { sameSceneScope } from "./scene-patch.js";

export interface VisitorReceipt {
  readonly ok: true;
  readonly commandId: CommandId;
  readonly visitorSpaceId: SpaceId;
  readonly revision: string;
  readonly simulationTime: string;
  readonly complete: boolean;
  readonly eventCount: number;
  readonly stateHash: string;
}

export interface VisitorRefusal {
  readonly ok: false;
  readonly commandId: CommandId;
  readonly code: string;
  readonly reason: string;
}

/** No matching journal receipt, e.g. a credential or transport failure. */
export interface VisitorCommandFailure {
  readonly ok: false;
  readonly commandId?: never;
  readonly code: string;
  readonly reason: string;
}

export type VisitorCommandResult = VisitorReceipt | VisitorRefusal | VisitorCommandFailure;

function decimal(value: unknown, path: string) {
  const text = string(value, path);
  if (!/^(0|[1-9][0-9]*)$/u.test(text))
    throw new ContractDecodeError(path, "expected a canonical unsigned decimal");
  return text;
}

export function buildVisitorCommand(
  context: unknown,
  scope: BrowserScope,
  commandId: CommandId,
  type: string,
  payload: object,
) {
  const { principalId, worldMembershipId, personaId, routingEpoch, authorityEpoch, ...request } =
    record(context, "visitorContext");
  if (!sameSceneScope(decodeObservationRequest(request), scope))
    throw new ContractDecodeError("visitorContext", "unexpected scope");
  const { tenantId, worldId, timelineId } = scope;
  const persona = decodeOpaqueId(personaId, "WorldPersonaId");
  return {
    schemaVersion: 1,
    ...scope,
    routingEpoch: decimal(routingEpoch, "routingEpoch"),
    authorityEpoch: decimal(authorityEpoch, "authorityEpoch"),
    command: encodeCanonicalNode({
      schemaVersion: 1,
      commandId,
      type,
      target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
      expected: {},
      issuedAt: new Date().toISOString(),
      context: { version: 1, correlationId: `correlation-${commandId}`, requestId: commandId },
      attribution: {
        principalId: decodeOpaqueId(principalId, "PrincipalId"),
        worldMembershipId: decodeOpaqueId(worldMembershipId, "WorldMembershipId"),
        personaId: persona,
        effectiveActorId: persona,
        causalRootActionId: `action-${commandId}`,
      },
      payload: { schemaVersion: 1, ...payload },
    }),
  };
}

export function decodeVisitorReceipt(body: unknown): VisitorReceipt {
  const result = record(decodeCanonicalNode(body), "result");
  const value = record(result.value, "value");
  if (
    result.outcome !== "committed" ||
    value.status !== "committed" ||
    typeof value.complete !== "boolean"
  )
    throw new ContractDecodeError("value", "expected a committed visitor receipt");
  return {
    ok: true,
    commandId: decodeOpaqueId(result.commandId, "CommandId"),
    visitorSpaceId: decodeOpaqueId(value.visitorSpaceId, "SpaceId"),
    revision: decimal(value.revision, "revision"),
    simulationTime: decimal(value.simulationTime, "simulationTime"),
    complete: value.complete,
    eventCount: nonNegativeInteger(value.eventCount, "eventCount"),
    stateHash: string(value.stateHash, "stateHash"),
  };
}

export function decodeVisitorRefusal(body: unknown): VisitorRefusal {
  const result = record(decodeCanonicalNode(body), "result");
  const value = record(result.value, "value");
  if (result.outcome !== "rejected" || (value.status !== "denied" && value.status !== "refused"))
    throw new ContractDecodeError("value", "expected a rejected visitor receipt");
  const denied = value.status === "denied";
  const refusal = denied ? value : record(value.refusal, "refusal");
  return {
    ok: false,
    commandId: decodeOpaqueId(result.commandId, "CommandId"),
    code: string(denied ? refusal.reasonCode : refusal.code, "code"),
    reason: string(refusal.reason, "reason"),
  };
}
