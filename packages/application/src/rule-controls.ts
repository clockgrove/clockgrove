import { ContractDecodeError, exactKeys, record } from "@clockgrove/contracts";
import { isRuleId } from "@clockgrove/domain";

export interface RuleControl {
  readonly ruleId: string | null;
  readonly enabled: boolean;
}

export function isRuleControlCommand(type: string): boolean {
  return type === "DisableRule" || type === "EnableRule";
}

export function decodeRuleControl(type: string, value: unknown): RuleControl {
  if (!isRuleControlCommand(type)) throw new ContractDecodeError("type", "unknown rule control");
  const payload = record(value, "payload");
  exactKeys(payload, ["schemaVersion"], ["ruleId"], "payload");
  if (payload.schemaVersion !== 1)
    throw new ContractDecodeError("payload.schemaVersion", "expected 1");
  const ruleId = payload.ruleId;
  if (Object.hasOwn(payload, "ruleId") && !isRuleId(ruleId))
    throw new ContractDecodeError("payload.ruleId", "expected a namespaced rule ID");
  return { ruleId: typeof ruleId === "string" ? ruleId : null, enabled: type === "EnableRule" };
}
