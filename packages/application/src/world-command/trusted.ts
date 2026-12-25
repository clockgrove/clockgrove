import { type CommandId, decodeOpaqueId, type RuleFiringId } from "@clockgrove/contracts";
import { RULE_FIRING_ID_PREFIX } from "@clockgrove/kernel";
import { TRUSTED_ID_PREFIX } from "../authority-decision.js";

/** A rule firing's command as the post-commit rule pass submits it (issue 526). */
export interface RuleFiringCommand {
  readonly firingId: RuleFiringId;
  /** The committed command whose transition fired the rule. */
  readonly triggerCommandId: CommandId;
  readonly commandType: string;
  /** The command payload (`ruleCommandPayload` of the intent). */
  readonly payload: Readonly<Record<string, unknown>>;
}

/** `trusted:rule:<digest>`: a rule firing's request ID, the digest of its firing ID. */
export function ruleCommandId(firingId: RuleFiringId): CommandId {
  return decodeOpaqueId(
    `${TRUSTED_ID_PREFIX}rule:${firingId.slice(RULE_FIRING_ID_PREFIX.length)}`,
    "CommandId",
  );
}
