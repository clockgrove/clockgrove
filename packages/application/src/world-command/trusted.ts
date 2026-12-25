import {
  type CommandId,
  decodeOpaqueId,
  type EventId,
  type ObjectId,
  type RuleFiringId,
} from "@clockgrove/contracts";
import { RULE_FIRING_ID_PREFIX } from "@clockgrove/kernel";
import { TRUSTED_ID_PREFIX } from "../authority-decision.js";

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
