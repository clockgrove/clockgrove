import {
  isAuthoringCommandType,
  PERCEPTION_MODALITIES,
  type PerceptionModality,
} from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { closedWorldRefusal } from "../commands/closed-world.js";
import {
  PERCEIVED_ACT_EVENT_TYPES,
  PERCEIVED_ACTS,
  PERCEPTION_RULE_EVENT_TYPES,
  type PerceivedAct,
} from "../events/perceivable-events.js";
import { type Attempt, together } from "../faults.js";
import { isPlainRecord } from "../spatial/parse.js";

export const RULE_SCHEMA_VERSION = 1 as const;

export const RULE_MAX_NODES = 256;
export const RULE_MAX_DEPTH = 16;
export const RULE_MAX_BINDINGS = 32;

export const THRESHOLD_QUANTITIES = [
  "needs.*",
  "resource.quantity",
  /** 1 while a thing burns, else 0. */
  "thing.burning",
  /** 1 while someone holds a thing, else 0. */
  "thing.held",
] as const;
export type ThresholdQuantity = (typeof THRESHOLD_QUANTITIES)[number] | `needs.${string}`;

export type RuleType = "integer" | "string" | "boolean";

export type RuleExpression =
  | Readonly<{ op: "literal"; type: "integer"; value: bigint }>
  | Readonly<{ op: "literal"; type: "string"; value: string }>
  | Readonly<{ op: "literal"; type: "boolean"; value: boolean }>
  | Readonly<{ op: "variable"; name: string }>
  | Readonly<{ op: "setting"; settingId: string }>
  | Readonly<{ op: "field"; name: string; type: RuleType }>
  | Readonly<{
      op: "add" | "sub" | "min" | "max" | "eq" | "ne" | "lt" | "le" | "gt" | "ge" | "and" | "or";
      left: RuleExpression;
      right: RuleExpression;
    }>
  | Readonly<{ op: "not"; operand: RuleExpression }>;

export type RuleTrigger =
  | Readonly<{ kind: "event"; eventType: string; eventVersion: number }>
  | Readonly<{ kind: "schedule"; everyMs: bigint; offsetMs: bigint }>
  | Readonly<{
      kind: "threshold";
      objectId: string | null;
      quantity: ThresholdQuantity;
      direction: "rising" | "falling";
      value: bigint;
    }>
  | Readonly<{
      kind: "geofence";
      regionId: string;
      transition: "entered" | "left";
      objectId: string | null;
    }>
  | RulePerceptionTrigger;

/** A character perceives something: which character, by which sense, what kind of event, and what it is about. */
export type RulePerceptionTrigger = Readonly<{
  kind: "perception";
  characterId: string;
  sense: PerceptionModality;
  eventType: string;
  /** The thing or actor the event is about; null for any. */
  aboutId: string | null;
  /** The one act it waits for; `aboutId` is then what that act was done to, never who did it. */
  act?: PerceivedAct;
}>;

export interface RuleBinding {
  readonly name: string;
  readonly expression: RuleExpression;
}

export interface RuleIntent {
  readonly commandType: string;
  readonly commandVersion: number;
  readonly payload: Readonly<Record<string, RuleExpression>>;
}

export interface RuleBudget {
  readonly maxFanout: number;
  readonly maxDepth: number;
  readonly cooldownMs: bigint;
}

export interface RuleDefinition {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly version: number;
  readonly trigger: RuleTrigger;
  readonly bindings: readonly RuleBinding[];
  readonly condition: RuleExpression | null;
  readonly intents: readonly RuleIntent[];
  readonly budget: RuleBudget;
}

export interface RuleCommandCatalogEntry {
  readonly type: string;
  readonly version: number;
}

export class RuleValidationError extends DomainValidationError {
  readonly code: string;
  constructor(path: string, message: string, code = "rule.invalid") {
    super(path, message);
    this.name = "RuleValidationError";
    this.code = code;
  }
}

function fail(path: string, message: string, code?: string): never {
  throw new RuleValidationError(path, message, code);
}

const MAX_TIME = 1n << 53n;

function exactRecord(
  value: unknown,
  path: string,
  keys: readonly string[],
  attempt: Attempt,
): Record<string, unknown> {
  if (!isPlainRecord(value)) return fail(path, "expected a record", "rule.type");
  for (const key of Object.keys(value)) {
    if (!keys.includes(key))
      attempt(() => fail(`${path}.${key}`, "unknown field", "rule.unknown-field"));
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key))
      attempt(() => fail(`${path}.${key}`, "missing field", "rule.missing-field"));
  }
  return value;
}

function intInRange(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    return fail(path, `expected an integer from ${min} to ${max}`, "rule.range");
  return value;
}

function bigintValue(value: unknown, path: string, min: bigint): bigint {
  if (typeof value !== "bigint") return fail(path, "expected a bigint", "rule.type");
  if (value < min) return fail(path, `expected at least ${min}n`, "rule.range");
  if (value > MAX_TIME) return fail(path, "exceeds 2^53", "rule.range");
  return value;
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128)
    return fail(path, "expected a non-empty string of at most 128 characters", "rule.type");
  return value;
}

function nullableId(value: unknown, path: string): string | null {
  return value === null ? null : text(value, path);
}

function oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value))
    return fail(path, `expected one of ${allowed.join(", ")}`, "rule.enum");
  return value as T;
}

const RULE_ID = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

export function isRuleId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && RULE_ID.test(value);
}
const NAME = /^[a-z][A-Za-z0-9]*$/;
const KEY = /^[a-z][A-Za-z0-9_]*$/;

function parseTrigger(value: unknown, path: string): RuleTrigger {
  return together<RuleTrigger>((attempt) => {
    if (!isPlainRecord(value)) return fail(path, "expected a record", "rule.type");
    const kind = oneOf(value["kind"], `${path}.kind`, [
      "event",
      "schedule",
      "threshold",
      "geofence",
      "perception",
    ] as const);
    const fields = (...keys: string[]) => exactRecord(value, path, ["kind", ...keys], attempt);
    switch (kind) {
      case "event": {
        const r = fields("eventType", "eventVersion");
        return {
          kind,
          eventType: attempt(() => text(r["eventType"], `${path}.eventType`)),
          eventVersion: attempt(() =>
            intInRange(r["eventVersion"], `${path}.eventVersion`, 1, Number.MAX_SAFE_INTEGER),
          ),
        };
      }
      case "schedule": {
        const r = fields("everyMs", "offsetMs");
        const everyMs = attempt(() => bigintValue(r["everyMs"], `${path}.everyMs`, 1n));
        const offsetMs = attempt(() => bigintValue(r["offsetMs"], `${path}.offsetMs`, 0n));
        if (everyMs !== undefined && offsetMs !== undefined && offsetMs >= everyMs)
          fail(`${path}.offsetMs`, "must be below everyMs", "rule.range");
        return { kind, everyMs, offsetMs };
      }
      case "threshold": {
        const r = fields("objectId", "quantity", "direction", "value");
        return {
          kind,
          objectId: attempt(() => nullableId(r["objectId"], `${path}.objectId`)),
          quantity: attempt(() => {
            const q = r["quantity"];
            if (
              typeof q === "string" &&
              q.startsWith("needs.") &&
              q.slice(6).trim() &&
              q.length <= 518
            )
              return q as ThresholdQuantity;
            return oneOf(q, `${path}.quantity`, THRESHOLD_QUANTITIES);
          }),
          direction: attempt(() =>
            oneOf(r["direction"], `${path}.direction`, ["rising", "falling"] as const),
          ),
          value: attempt(() => signedValue(r["value"], `${path}.value`)),
        };
      }
      case "geofence": {
        const r = fields("regionId", "transition", "objectId");
        return {
          kind,
          regionId: attempt(() => text(r["regionId"], `${path}.regionId`)),
          transition: attempt(() =>
            oneOf(r["transition"], `${path}.transition`, ["entered", "left"] as const),
          ),
          objectId: attempt(() => nullableId(r["objectId"], `${path}.objectId`)),
        };
      }
      case "perception": {
        const named = Object.hasOwn(value, "act");
        const r = fields("characterId", "sense", "eventType", "aboutId", ...(named ? ["act"] : []));
        const trigger = {
          kind,
          characterId: attempt(() => text(r["characterId"], `${path}.characterId`)),
          sense: attempt(() => oneOf(r["sense"], `${path}.sense`, PERCEPTION_MODALITIES)),
          eventType: attempt(() =>
            oneOf(r["eventType"], `${path}.eventType`, PERCEPTION_RULE_EVENT_TYPES),
          ),
          aboutId: attempt(() => nullableId(r["aboutId"], `${path}.aboutId`)),
        };
        if (!named) return trigger;
        const act = oneOf(r["act"], `${path}.act`, PERCEIVED_ACTS);
        const { eventType, sense } = trigger;
        // No other event says which act it was, and no other sense tells one from another.
        if (eventType !== undefined && !PERCEIVED_ACT_EVENT_TYPES.includes(eventType))
          fail(`${path}.act`, `${eventType} names no act`);
        if (sense !== undefined && sense !== "sight")
          fail(`${path}.act`, "only sight tells one act from another");
        return { ...trigger, act };
      }
    }
  });
}

function signedValue(value: unknown, path: string): bigint {
  if (typeof value !== "bigint") return fail(path, "expected a bigint", "rule.type");
  if (value < -MAX_TIME || value > MAX_TIME) fail(path, "out of range", "rule.range");
  return value;
}

/** The type of every name in scope; undefined for one whose expression could not be read. */
type Scope = Map<string, RuleType | undefined>;

function triggerVariables(trigger: RuleTrigger | undefined): Scope {
  const vars: Scope = new Map([["at", "integer"]]);
  switch (trigger?.kind) {
    case "schedule":
      vars.set("occurrence", "integer");
      break;
    case "threshold":
      vars.set("subject", "string");
      vars.set("value", "integer");
      break;
    case "geofence":
      vars.set("subject", "string");
      break;
    case "event":
    case "perception":
      break;
  }
  return vars;
}

interface ExprContext {
  readonly settings: ReadonlySet<string> | undefined;
  readonly scope: Scope;
  /** Absent when it could not be read: no field is then blamed for it. */
  readonly trigger: RuleTrigger | undefined;
  /** Whether a part that declares names could not be read, so that no name is unknown. */
  open: boolean;
  nodes: number;
}

interface TypedExpression {
  readonly node: RuleExpression;
  /** Absent when what gives it could not be read: nothing is then a mismatch. */
  readonly type: RuleType | undefined;
}
const UNREAD: TypedExpression = {
  node: { op: "literal", type: "boolean", value: false },
  type: undefined,
};

const BINARY_RULES: Record<string, { operands: RuleType | "same"; result: RuleType | "operand" }> =
  {
    add: { operands: "integer", result: "integer" },
    sub: { operands: "integer", result: "integer" },
    min: { operands: "integer", result: "integer" },
    max: { operands: "integer", result: "integer" },
    lt: { operands: "integer", result: "boolean" },
    le: { operands: "integer", result: "boolean" },
    gt: { operands: "integer", result: "boolean" },
    ge: { operands: "integer", result: "boolean" },
    eq: { operands: "same", result: "boolean" },
    ne: { operands: "same", result: "boolean" },
    and: { operands: "boolean", result: "boolean" },
    or: { operands: "boolean", result: "boolean" },
  };

function parseExpression(
  value: unknown,
  path: string,
  ctx: ExprContext,
  depth: number,
  laterNames: ReadonlySet<string>,
): TypedExpression {
  if (!isPlainRecord(value)) return fail(path, "expected an expression record", "rule.type");
  if (depth > RULE_MAX_DEPTH) fail(path, `nesting exceeds ${RULE_MAX_DEPTH}`, "rule.depth");
  ctx.nodes += 1;
  // The rule is refused for its size once; the rest is not read.
  if (ctx.nodes > RULE_MAX_NODES + 1) return UNREAD;
  if (ctx.nodes > RULE_MAX_NODES) fail(path, `rule exceeds ${RULE_MAX_NODES} nodes`, "rule.size");
  const op = value["op"];
  if (typeof op !== "string") return fail(`${path}.op`, "expected an operator", "rule.type");
  return together<TypedExpression>((attempt) => {
    const fields = (...keys: string[]) => exactRecord(value, path, ["op", ...keys], attempt);
    const operand = (raw: unknown, at: string) =>
      attempt(() => parseExpression(raw, at, ctx, depth + 1, laterNames)) ?? UNREAD;
    const expect = (found: TypedExpression, type: RuleType | undefined, at: string, what: string) =>
      attempt(() => {
        if (found.type !== undefined && type !== undefined && found.type !== type)
          fail(at, what, "rule.type-mismatch");
      });
    if (op === "literal") {
      const r = fields("type", "value");
      const type = oneOf(r["type"], `${path}.type`, ["integer", "string", "boolean"] as const);
      const v = r["value"];
      if (type === "integer")
        return { node: { op, type, value: signedValue(v, `${path}.value`) }, type };
      if (type === "string") {
        if (typeof v !== "string") return fail(`${path}.value`, "expected a string", "rule.type");
        return { node: { op, type, value: v }, type };
      }
      if (typeof v !== "boolean") return fail(`${path}.value`, "expected a boolean", "rule.type");
      return { node: { op, type, value: v }, type };
    }
    if (op === "variable") {
      const name = fields("name")["name"];
      if (typeof name !== "string") return fail(`${path}.name`, "expected a name", "rule.type");
      const later = laterNames.has(name);
      if (!ctx.scope.has(name) && (later || !ctx.open))
        fail(
          path,
          later ? `binding ${name} is declared later` : `unknown variable ${name}`,
          "rule.reference",
        );
      return { node: { op, name }, type: ctx.scope.get(name) };
    }
    if (op === "setting") {
      const settingId = fields("settingId")["settingId"];
      if (typeof settingId !== "string" || !settingId.trim())
        return fail(`${path}.settingId`, "expected a setting id", "rule.type");
      if (ctx.settings && !ctx.settings.has(settingId))
        return fail(`${path}.settingId`, "expected a declared commons setting", "rule.reference");
      return { node: { op, settingId }, type: "string" };
    }
    if (op === "field") {
      const r = fields("name", "type");
      if (ctx.trigger !== undefined && ctx.trigger.kind !== "event")
        attempt(() => fail(path, "field access requires an event trigger", "rule.reference"));
      const name = attempt(() => {
        const name = r["name"];
        if (typeof name !== "string" || !KEY.test(name))
          return fail(`${path}.name`, "expected a field name", "rule.type");
        return name;
      });
      const type = oneOf(r["type"], `${path}.type`, ["integer", "string", "boolean"] as const);
      return { node: { op, name: name!, type }, type };
    }
    if (op === "not") {
      const inner = operand(fields("operand")["operand"], `${path}.operand`);
      expect(inner, "boolean", `${path}.operand`, "expected a boolean operand");
      return { node: { op, operand: inner.node }, type: "boolean" };
    }
    if (Object.hasOwn(BINARY_RULES, op)) {
      const rule = BINARY_RULES[op]!;
      const r = fields("left", "right");
      const left = operand(r["left"], `${path}.left`);
      const right = operand(r["right"], `${path}.right`);
      const type = rule.operands === "same" ? left.type : rule.operands;
      expect(left, type, `${path}.left`, `expected ${type} operand`);
      expect(right, type, `${path}.right`, `expected ${type} operand`);
      return {
        node: { op: op as "add", left: left.node, right: right.node },
        type: rule.result as RuleType,
      };
    }
    return fail(path, `unknown operator ${op}`, "rule.operator");
  });
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

export function validateRuleDefinition(
  value: unknown,
  catalog: readonly RuleCommandCatalogEntry[],
  path = "rule",
  settings?: ReadonlySet<string>,
): RuleDefinition {
  return deepFreeze(
    together<RuleDefinition>((attempt) => {
      const r = exactRecord(
        value,
        path,
        ["schemaVersion", "id", "version", "trigger", "bindings", "condition", "intents", "budget"],
        attempt,
      );
      attempt(() => {
        if (r["schemaVersion"] !== RULE_SCHEMA_VERSION)
          fail(`${path}.schemaVersion`, `expected ${RULE_SCHEMA_VERSION}`, "rule.schema-version");
      });
      const id = attempt(() => {
        const id = r["id"];
        return isRuleId(id)
          ? id
          : fail(`${path}.id`, "expected a namespaced dotted identifier", "rule.type");
      });
      const version = attempt(() =>
        intInRange(r["version"], `${path}.version`, 1, Number.MAX_SAFE_INTEGER),
      );
      const trigger = attempt(() => parseTrigger(r["trigger"], `${path}.trigger`));
      let maxFanout = 64;
      const budget = attempt(() =>
        together<RuleBudget>((attempt) => {
          const at = `${path}.budget`;
          const b = exactRecord(r["budget"], at, ["maxFanout", "maxDepth", "cooldownMs"], attempt);
          return {
            maxFanout: attempt(
              () => (maxFanout = intInRange(b["maxFanout"], `${at}.maxFanout`, 1, 64)),
            ),
            maxDepth: attempt(() => intInRange(b["maxDepth"], `${at}.maxDepth`, 1, 8)),
            cooldownMs: attempt(() => bigintValue(b["cooldownMs"], `${at}.cooldownMs`, 0n)),
          };
        }),
      );
      const ctx: ExprContext = {
        settings,
        scope: triggerVariables(trigger),
        trigger,
        open: trigger === undefined,
        nodes: 0,
      };
      const bindings = attempt(() => parseBindings(r["bindings"], `${path}.bindings`, ctx));
      const condition = attempt(() => {
        if (r["condition"] === null) return null;
        const c = parseExpression(r["condition"], `${path}.condition`, ctx, 1, NO_NAMES);
        if (c.type !== undefined && c.type !== "boolean")
          fail(`${path}.condition`, "condition must be boolean", "rule.type-mismatch");
        return c.node;
      });
      const intents = attempt(() => {
        const at = `${path}.intents`;
        const raw = r["intents"];
        if (!Array.isArray(raw)) return fail(at, "expected an array", "rule.type");
        if (raw.length < 1) fail(at, "expected at least one intent", "rule.range");
        if (raw.length > maxFanout)
          fail(at, `more intents than maxFanout ${maxFanout}`, "rule.fanout");
        return together<RuleIntent[]>((attempt) =>
          raw.map((one, i) => attempt(() => parseIntent(one, `${at}[${i}]`, ctx, catalog))!),
        );
      });
      return {
        schemaVersion: RULE_SCHEMA_VERSION,
        id,
        version,
        trigger,
        bindings,
        condition,
        intents,
        budget,
      };
    }),
  );
}

const NO_NAMES: ReadonlySet<string> = new Set();

function parseBindings(value: unknown, path: string, ctx: ExprContext): RuleBinding[] {
  return together<RuleBinding[]>((attempt) => {
    // Open while the names are unread, and after any that cannot be.
    const { open } = ctx;
    ctx.open = true;
    if (!Array.isArray(value)) return fail(path, "expected an array", "rule.type");
    if (value.length > RULE_MAX_BINDINGS)
      fail(path, `at most ${RULE_MAX_BINDINGS} bindings`, "rule.range");
    const names = value.map((b) =>
      isPlainRecord(b) && typeof b["name"] === "string" ? b["name"] : undefined,
    );
    ctx.open = open || names.includes(undefined);
    return value.map((raw, i) => {
      const at = `${path}[${i}]`;
      return attempt(() =>
        together<RuleBinding>((attempt) => {
          const b = exactRecord(raw, at, ["name", "expression"], attempt);
          const name = attempt(() => {
            const name = b["name"];
            if (typeof name !== "string" || !NAME.test(name))
              return fail(`${at}.name`, "expected a lower-camel binding name", "rule.type");
            if (ctx.scope.has(name)) fail(`${at}.name`, "name already in scope", "rule.duplicate");
            return name;
          });
          const later = new Set(names.slice(i + 1).filter((one) => one !== undefined));
          const expression = attempt(() =>
            parseExpression(b["expression"], `${at}.expression`, ctx, 1, later),
          );
          // A name at fault is still declared, but which type it has is not known.
          const written = names[i];
          if (written !== undefined)
            ctx.scope.set(written, name === undefined ? undefined : expression?.type);
          return { name, expression: expression?.node };
        }),
      )!;
    });
  });
}

function parseIntent(
  value: unknown,
  path: string,
  ctx: ExprContext,
  catalog: readonly RuleCommandCatalogEntry[],
): RuleIntent {
  return together<RuleIntent>((attempt) => {
    const o = exactRecord(value, path, ["commandType", "commandVersion", "payload"], attempt);
    const commandType = attempt(() => text(o["commandType"], `${path}.commandType`));
    attempt(() => {
      if (
        commandType !== undefined &&
        closedWorldRefusal({ type: commandType, payload: o["payload"] }) !== undefined
      )
        fail(
          `${path}.commandType`,
          "closed worlds require a transfer from existing inventory",
          "rule.closed-world",
        );
    });
    const commandVersion = attempt(() =>
      intInRange(o["commandVersion"], `${path}.commandVersion`, 1, Number.MAX_SAFE_INTEGER),
    );
    if (
      commandType !== undefined &&
      commandVersion !== undefined &&
      (isAuthoringCommandType(commandType) ||
        !catalog.some((c) => c.type === commandType && c.version === commandVersion))
    )
      attempt(() =>
        fail(
          `${path}.commandType`,
          `${commandType}@${commandVersion} is not in the command catalog`,
          "rule.command",
        ),
      );
    const given = o["payload"];
    if (!isPlainRecord(given)) return fail(`${path}.payload`, "expected a record", "rule.type");
    const payload: Record<string, RuleExpression> = {};
    for (const key of Object.keys(given))
      attempt(() => {
        const at = `${path}.payload.${key}`;
        if (!KEY.test(key)) attempt(() => fail(at, "invalid payload key", "rule.type"));
        payload[key] = parseExpression(given[key], at, ctx, 1, NO_NAMES).node;
      });
    return { commandType, commandVersion, payload };
  });
}
