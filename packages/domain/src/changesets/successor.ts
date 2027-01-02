import { together } from "../faults.js";
import { exactRecord, literal, text } from "../spatial/parse.js";

export const SUCCESSOR_POLICY_TYPE = "clockgrove.lifecycle-successor-policy";
export interface InstalledSuccessorPolicy {
  readonly policyRef: string;
  readonly rule: string;
}

/** A named declaration for the existing lifecycle successor-intent primitive. */
export function decodeSuccessorPolicy(value: unknown): string {
  return together<{ rule: string }>((attempt) => {
    const policy = exactRecord(value, "policy", ["type", "rule"], [], attempt);
    attempt(() => literal(policy.type, "policy.type", SUCCESSOR_POLICY_TYPE));
    return { rule: attempt(() => text(policy.rule, "policy.rule")) };
  }).rule;
}

export function authoredSuccessor(
  action: "create" | "update" | "remove",
  value: unknown,
  declarations: readonly InstalledSuccessorPolicy[],
) {
  const p = exactRecord(value, "payload", [
    "schemaVersion",
    "opId",
    "action",
    "target",
    "id",
    ...(action === "remove" ? [] : ["policyRef"]),
    ...(action === "create" ? ["symbol"] : []),
  ]);
  literal(p.schemaVersion, "payload.schemaVersion", 1);
  text(p.opId, "payload.opId");
  literal(p.action, "payload.action", action);
  literal(p.target, "payload.target", "policy-reference");
  const slot = "lifecycle.successor";
  if (action === "create") {
    literal(p.id, "payload.id", slot);
    if (p.symbol !== null) text(p.symbol, "payload.symbol");
  } else {
    literal(exactRecord(p.id, "payload.id", ["id"]).id, "payload.id.id", slot);
  }
  if (action === "remove")
    return {
      type: "policy.successor-unreferenced" as const,
      payload: { slot: "lifecycle.successor" as const },
    };
  const policyRef = text(p.policyRef, "payload.policyRef");
  const policy = declarations.find((declaration) => declaration.policyRef === policyRef);
  if (!policy) throw new RangeError("installed lifecycle successor policy required");
  return { type: "policy.successor-referenced" as const, payload: policy };
}
