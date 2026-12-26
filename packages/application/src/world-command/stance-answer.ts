import { type CommandEnvelope, decodeOpaqueId } from "@clockgrove/contracts";
import { canonicalBytes, STANCE_ANSWER, sha256Hex } from "@clockgrove/kernel";
import { TRUSTED_ID_PREFIX } from "../authority-decision.js";
import type { StanceAsked } from "../stances.js";
import { runWorldCommand } from "./run.js";
import { trustedRequest, type WorldPartitionRequest } from "./trusted.js";
import {
  TRUSTED_COMMAND_ISSUED_AT,
  type WorldCommandPorts,
  type WorldCommandResult,
} from "./types.js";

/**
 * A character's answer by its pack's stances ([stances](../../../kernel/docs/stances.md)), run as the
 * character under the world's system principal. Its id is the message's, so a turn that runs again
 * gets the answer it was given.
 */
export function executeStanceAnswer(
  request: WorldPartitionRequest,
  { actorId, speaker, heard, sessionId, messageId, silent }: StanceAsked,
  /** The world's players are all in it together, as in a private world. */
  together: boolean,
  ports: WorldCommandPorts,
): Promise<WorldCommandResult> {
  const { authorization, target } = request;
  const { tenantId, worldId, timelineId } = target;
  if (
    authorization.tenantId !== tenantId ||
    authorization.principalId !== `system:world:${worldId}`
  )
    throw new TypeError("a character's answer requires the world system principal");
  const digest = sha256Hex(canonicalBytes([tenantId, sessionId, messageId]));
  const commandId = decodeOpaqueId(`${TRUSTED_ID_PREFIX}answer:${digest}`, "CommandId");
  const { subjects, claims } = heard;
  const command: CommandEnvelope<string, unknown> = {
    schemaVersion: 1,
    commandId,
    type: STANCE_ANSWER,
    target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
    expected: {},
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: {
      version: 1,
      correlationId: decodeOpaqueId(commandId, "CorrelationId"),
      requestId: commandId,
    },
    attribution: {
      principalId: authorization.principalId,
      effectiveActorId: actorId,
      causalRootActionId: decodeOpaqueId(`action:${commandId}`, "ActionId"),
    },
    payload: { schemaVersion: 1, speaker, subjects, claims, together, silent },
  };
  return runWorldCommand(trustedRequest(request, command), ports);
}
