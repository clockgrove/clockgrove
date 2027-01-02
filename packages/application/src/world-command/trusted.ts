import {
  type CommandEnvelope,
  type CommandId,
  decodeOpaqueId,
  type EventId,
  type ObjectId,
  type RuleFiringId,
  type TenantId,
  type TimelineId,
  type WorldId,
} from "@clockgrove/contracts";
import { canonicalBytes, RULE_FIRING_ID_PREFIX } from "@clockgrove/kernel";
import { allowDecision, callerDecisionInputs, TRUSTED_ID_PREFIX } from "../authority-decision.js";
import type { RuntimeAuthorizationContext } from "../persistence.js";
import type { WorldCommandRequest, WorldRoute } from "./types.js";

/** The character a rule on perceiving acts for, and the event that character perceived. */
export interface PerceivedCause {
  readonly characterId: ObjectId;
  readonly eventId: EventId;
}

/** A rule firing's command as the post-commit rule pass submits it (issue 526). */
export interface RuleFiringCommand {
  readonly firingId: RuleFiringId;
  /** The committed command whose transition fired the rule. */
  readonly triggerCommandId: CommandId;
  readonly commandType: string;
  /** The command payload (`ruleCommandPayload` of the intent). */
  readonly payload: Readonly<Record<string, unknown>>;
  /** Set when the character's own rule fired: the act is theirs, and the event perceived its cause. */
  readonly perceived?: PerceivedCause;
}

/** `trusted:rule:<digest>`: a rule firing's request ID, the digest of its firing ID. */
export function ruleCommandId(firingId: RuleFiringId): CommandId {
  return decodeOpaqueId(
    `${TRUSTED_ID_PREFIX}rule:${firingId.slice(RULE_FIRING_ID_PREFIX.length)}`,
    "CommandId",
  );
}

export interface WorldPartitionRequest {
  readonly authorization: RuntimeAuthorizationContext;
  readonly target: Readonly<{ tenantId: TenantId; worldId: WorldId; timelineId: TimelineId }>;
  readonly route: WorldRoute;
  /** As `JournalExecuteRequest.undoLine`: what is done for a message holds only on the line it was read on. */
  readonly undoLine?: bigint | undefined;
}

/** The world's own command, as its system principal is allowed to give it. */
export function trustedRequest(
  request: WorldPartitionRequest,
  command: CommandEnvelope<string, unknown>,
): WorldCommandRequest {
  const { authorization, route, undoLine } = request;
  return {
    authorization,
    command,
    commandBytes: canonicalBytes(command),
    route,
    ...(undoLine !== undefined && { undoLine }),
    authorityDecision: allowDecision({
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
    }),
  };
}
