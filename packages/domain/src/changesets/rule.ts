import { canonicalSerialize } from "../components/registry/index.js";
import {
  type RuleCommandCatalogEntry,
  type RuleDefinition,
  validateRuleDefinition,
} from "../rules/rules.js";
import { exactRecord, fail, literal, oneOf, text, time, version } from "../spatial/parse.js";

export interface AuthoredRuleChange {
  readonly ruleId: string;
  readonly rule: RuleDefinition | null;
}

/** Decode the full normalized operation, including its versioned rule intents. */
export function decodeAuthoredRule(
  value: unknown,
  removing: boolean,
  catalog: readonly RuleCommandCatalogEntry[],
  prior?: AuthoredRuleChange,
): AuthoredRuleChange {
  const base = exactRecord(
    value,
    "payload",
    ["schemaVersion", "opId", "target", "action", "id"],
    ["symbol", "rule"],
  );
  literal(base.schemaVersion, "payload.schemaVersion", 1);
  text(base.opId, "payload.opId");
  literal(base.target, "payload.target", "rule");
  const action = oneOf(
    base.action,
    "payload.action",
    removing ? (["remove"] as const) : (["create", "update"] as const),
  );
  const fields = ["schemaVersion", "opId", "target", "action", "id"];
  if (action === "create") fields.push("symbol");
  if (action !== "remove") fields.push("rule");
  exactRecord(value, "payload", fields);
  if (action === "create" && base.symbol !== null) text(base.symbol, "payload.symbol");
  const ruleId =
    action === "create"
      ? text(base.id, "payload.id")
      : text(exactRecord(base.id, "payload.id", ["id"]).id, "payload.id.id");
  if (prior) {
    if (prior.ruleId !== ruleId)
      return fail("payload.id", "recorded rule must match the operation");
    if (action === "create" && prior.rule !== null)
      return fail("payload.id", "rule already exists");
    if (action !== "create" && prior.rule === null)
      return fail("payload.id", "rule has been removed");
  }
  const rule = removing ? null : validateRuleDefinition(base.rule, catalog, "payload.rule");
  if (rule !== null && rule.id !== ruleId)
    return fail("payload.rule.id", "must match the operation ID");
  return { ruleId, rule };
}

/** Cadence edits retain the installed signed declaration, including branch-created identities. */
export function authoredSchedule(
  action: "create" | "update" | "remove",
  value: unknown,
  installed: readonly RuleDefinition[],
  prior?: AuthoredRuleChange,
): AuthoredRuleChange {
  const fields = ["schemaVersion", "opId", "target", "action", "id"];
  if (action === "create") fields.push("symbol");
  if (action !== "remove") fields.push("everyMs", "offsetMs", "commandType", "commandVersion");
  const op = exactRecord(value, "payload", fields);
  literal(op.schemaVersion, "payload.schemaVersion", 1);
  literal(op.action, "payload.action", action);
  literal(op.target, "payload.target", "schedule");
  text(op.opId, "payload.opId");
  if (action === "create" && op.symbol !== null) text(op.symbol, "payload.symbol");
  const id =
    action === "create"
      ? text(op.id, "payload.id")
      : text(exactRecord(op.id, "payload.id", ["id"]).id, "payload.id.id");
  if (prior && prior.ruleId !== id)
    return fail("payload.id", "recorded rule must match the operation");
  if (action === "create" && (installed.some((rule) => rule.id === id) || prior?.rule))
    return fail("payload.id", "rule already exists");
  const commandType = action === "remove" ? undefined : text(op.commandType, "payload.commandType");
  const commandVersion =
    action === "remove" ? undefined : version(op.commandVersion, "payload.commandVersion");
  const matches = installed.filter(
    (rule) =>
      rule.trigger.kind === "schedule" &&
      (action === "create"
        ? rule.intents.length === 1 &&
          rule.intents[0]!.commandType === commandType &&
          rule.intents[0]!.commandVersion === commandVersion
        : rule.id === id ||
          (!installed.some((candidate) => candidate.id === id) &&
            !!prior?.rule &&
            canonicalSerialize({ ...prior.rule, id: rule.id, trigger: rule.trigger }) ===
              canonicalSerialize(rule))),
  );
  const signed = matches[0];
  if (matches.length !== 1 || !signed || signed.intents.length !== 1)
    return fail("payload.id", "one signed schedule with one declared intent is required");
  if (
    action !== "create" &&
    prior &&
    (prior.ruleId !== id ||
      !prior.rule ||
      prior.rule.trigger.kind !== "schedule" ||
      canonicalSerialize({ ...prior.rule, id: signed.id, trigger: signed.trigger }) !==
        canonicalSerialize(signed))
  )
    return fail("payload.id", "the signed command declaration is no longer active");
  if (action === "remove") return { ruleId: id, rule: null };
  const intent = signed.intents[0]!;
  if (commandType !== intent.commandType || commandVersion !== intent.commandVersion)
    return fail("payload.commandType", "command must match the signed schedule intent");
  const everyMs = time(op.everyMs, "payload.everyMs"),
    offsetMs = time(op.offsetMs, "payload.offsetMs");
  if (everyMs === 0n || everyMs > 1n << 53n || offsetMs >= everyMs)
    return fail("payload.everyMs", "cadence must be positive, bounded, and exceed its offset");
  return { ruleId: id, rule: { ...signed, id, trigger: { kind: "schedule", everyMs, offsetMs } } };
}
