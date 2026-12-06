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

/**
 * The top-level payload fields whose command contracts take a bigint (simulation times and
 * fixed-point quantities: `world.advance`, the movement and portal commands); the kernel refuses a
 * number there. Every other integer field takes a number.
 */
const BIGINT_PAYLOAD_FIELDS: ReadonlySet<string> = new Set([
  "at",
  "observeUntil",
  "targetTime",
  "unitsPerSecond",
]);

/**
 * The command payload of a rule intent, as every executor submits it: `schemaVersion` is the
 * intent's command version, and each rule integer is a bigint for the fields above and inside nested
 * values, a number elsewhere when safe.
 */
export function ruleCommandPayload(intent: {
  readonly commandVersion: number;
  readonly payload: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = { schemaVersion: intent.commandVersion };
  for (const [key, value] of Object.entries(intent.payload))
    payload[key] =
      !BIGINT_PAYLOAD_FIELDS.has(key) &&
      typeof value === "bigint" &&
      value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(value)
        : value;
  return payload;
}
