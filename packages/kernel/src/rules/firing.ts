import { canonicalBytes } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";

export const RULE_FIRING_ID_PREFIX = "rule-firing:";

export interface RuleFiringIdentity {
  readonly worldId: string;
  readonly timelineId: string;
  readonly ruleId: string;
  readonly ruleVersion: number;
  readonly triggerKey: string;
  readonly intentKey: string;
}

/** `rule-firing:` and the SHA-256 of the canonical `[worldId, timelineId, ruleId, ruleVersion, triggerKey, intentKey]`. */
export function ruleFiringId(identity: RuleFiringIdentity): string {
  const { worldId, timelineId, ruleId, ruleVersion, triggerKey, intentKey } = identity;
  return `${RULE_FIRING_ID_PREFIX}${sha256Hex(
    canonicalBytes([worldId, timelineId, ruleId, ruleVersion, triggerKey, intentKey]),
  )}`;
}
