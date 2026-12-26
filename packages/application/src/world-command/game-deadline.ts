import { type CommandEnvelope, decodeOpaqueId } from "@clockgrove/contracts";
import { TRUSTED_ID_PREFIX } from "../authority-decision.js";
import { runWorldCommand } from "./run.js";
import { trustedRequest, type WorldPartitionRequest } from "./trusted.js";
import {
  TRUSTED_COMMAND_ISSUED_AT,
  type WorldCommandPorts,
  type WorldCommandResult,
} from "./types.js";

/** One alarm attempt against the revision that contained the expired round. */
export function executeGameDeadline(
  request: WorldPartitionRequest,
  revision: bigint,
  deadline: bigint,
  ports: WorldCommandPorts,
): Promise<WorldCommandResult> {
  const {
    authorization,
    target: { tenantId, worldId, timelineId },
  } = request;
  if (
    authorization.tenantId !== tenantId ||
    authorization.principalId !== `system:world:${worldId}` ||
    !ports.wallTime ||
    ports.wallTime() < deadline
  )
    throw new TypeError("a due game deadline requires the world clock owner");
  const id = `${TRUSTED_ID_PREFIX}game:${timelineId}:${request.route.partitionId}:${revision}:${deadline}`;
  const command: CommandEnvelope<string, unknown> = {
    schemaVersion: 1,
    commandId: decodeOpaqueId(id, "CommandId"),
    type: "world.game-deadline",
    target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
    expected: { partitionRevision: revision },
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: { version: 1, correlationId: decodeOpaqueId(id, "CorrelationId"), requestId: id },
    attribution: {
      effectiveActorId: "clockgrove:due-work",
      causalRootActionId: decodeOpaqueId(`action:${id}`, "ActionId"),
    },
    payload: { schemaVersion: 1, deadline: String(deadline) },
  };
  return runWorldCommand(trustedRequest(request, command), ports);
}
