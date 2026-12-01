import {
  CHANGESET_ACTIONS,
  CHANGESET_GRANTS,
  CHANGESET_MAX_BYTES,
  CHANGESET_MAX_ID_LENGTH,
  CHANGESET_MAX_LIST,
  CHANGESET_MAX_OPERATIONS,
  CHANGESET_MAX_OPTIONS,
  CHANGESET_MAX_SUMMARY_LENGTH,
  CHANGESET_MAX_TEXT_LENGTH,
  CHANGESET_SCHEMA_VERSION,
  CHANGESET_TARGETS,
  type ChangesetCommandEffect,
  type ChangesetHead,
  type ChangesetOperation,
  type ChangesetPackCatalog,
  type ChangesetRefusal,
  type ChangesetRefusalCode,
  type ChangesetTarget,
  type ChangesetValidation,
  type WorldChangeset,
} from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { canonicalSerialize, compareUtf16, immutableCopy } from "../components/registry/index.js";
import {
  type RuleCommandCatalogEntry,
  type RuleDefinition,
  RuleValidationError,
  validateRuleDefinition,
} from "../rules/rules.js";
import { sha256Hex } from "../sha256.js";
import { isPlainRecord } from "../spatial/parse.js";
import { parseSpatialRegion, type SpatialRegion } from "../spatial/region.js";
import type { WorldState } from "../world.js";

export type NormalizedChangeset = WorldChangeset<RuleDefinition, SpatialRegion>;
export type NormalizedOperation = ChangesetOperation<RuleDefinition, SpatialRegion>;
export type WorldChangesetValidation = ChangesetValidation<RuleDefinition, SpatialRegion>;

/** Everything a changeset is validated against. The validator reads nothing else. */
export interface ChangesetValidationInput {
  /** The base partition's state; its timeline, partition and revision must be in `heads`. */
  readonly world: WorldState;
  /** The timeline's current partition head vector, strictly ordered by partition ID. */
  readonly heads: readonly ChangesetHead[];
  readonly pack: ChangesetPackCatalog;
  /** The command catalog, as `validateRuleDefinition` takes it. */
  readonly commands: readonly RuleCommandCatalogEntry[];
  /** What each command may cause, for the rule-cycle check; an absent command causes nothing. */
  readonly commandEffects: readonly ChangesetCommandEffect[];
}

const ROOT = "changeset";
const MAX_VALUE_DEPTH = 16;
const MAX_TIME = 1n << 53n;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:@/#-]*$/u;
const SYMBOL = /^[a-z][a-z0-9-]*$/u;
const FORBIDDEN_KEYS = new Set(["sql", "code", "script", "prompt", "query"]);
const CREDENTIAL_KEYS = new Set([
  "apikey",
  "api_key",
  "credential",
  "credentials",
  "password",
  "privatekey",
  "secret",
  "token",
]);
const TARGET_FIELDS: Readonly<Record<ChangesetTarget, readonly string[]>> = {
  entity: ["archetypeId", "spaceId", "locationId"],
  component: ["entityId", "componentType", "componentVersion", "value"],
  relationship: ["kind", "fromId", "toId"],
  rule: ["rule"],
  schedule: ["everyMs", "offsetMs", "commandType", "commandVersion"],
  space: ["region"],
  portal: ["fromSpaceId", "toSpaceId"],
  "asset-binding": ["subjectId", "assetId"],
  "policy-reference": ["policyRef"],
};
/** The kind of object each reference field names. */
const REF_KIND: Readonly<Record<string, ChangesetTarget>> = {
  spaceId: "space",
  fromSpaceId: "space",
  toSpaceId: "space",
  locationId: "entity",
  toLocationId: "entity",
  entityId: "entity",
  subjectId: "entity",
  fromId: "entity",
  toId: "entity",
};

class Refused extends Error {
  constructor(
    readonly code: ChangesetRefusalCode,
    readonly path: string,
    readonly reason: string,
  ) {
    super(`${path}: ${reason}`);
  }
}

/** A domain validator's message without its leading `<path>: `. */
function reasonOf(error: DomainValidationError): string {
  const prefix = `${error.path}: `;
  return error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
}

function refuse(code: ChangesetRefusalCode, path: string, message: string): never {
  throw new Refused(code, path, message);
}

function forbiddenCode(key: string): ChangesetRefusalCode | undefined {
  const lower = key.toLowerCase();
  if (CREDENTIAL_KEYS.has(lower)) return "credential";
  if (FORBIDDEN_KEYS.has(lower)) return "forbidden_content";
  return undefined;
}

/** Exact keys; every unknown and every missing key is reported, unknown first. */
function exact(
  value: unknown,
  path: string,
  keys: readonly string[],
  out: ChangesetRefusal[] | undefined = undefined,
): Record<string, unknown> {
  if (!isPlainRecord(value)) return refuse("invalid_type", path, "expected a record");
  const problems: ChangesetRefusal[] = [];
  for (const key of Object.keys(value)) {
    if (!keys.includes(key))
      problems.push({
        code: forbiddenCode(key) ?? "unknown_field",
        path: `${path}.${key}`,
        message: "field is not permitted",
      });
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key))
      problems.push({ code: "missing_field", path: `${path}.${key}`, message: "missing field" });
  }
  if (problems.length === 0) return value;
  if (out === undefined) {
    const first = problems[0]!;
    return refuse(first.code, first.path, first.message);
  }
  out.push(...problems);
  return value;
}

function str(value: unknown, path: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max)
    return refuse("invalid_type", path, `expected a non-empty string of at most ${max} characters`);
  return value;
}

function id(value: unknown, path: string): string {
  const s = str(value, path, CHANGESET_MAX_ID_LENGTH);
  if (!ID.test(s)) refuse("invalid_type", path, "expected an identifier");
  return s;
}

function int(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    return refuse("out_of_range", path, `expected an integer from ${min} to ${max}`);
  return value;
}

function big(value: unknown, path: string, min: bigint, max: bigint): bigint {
  if (typeof value !== "bigint") return refuse("invalid_type", path, "expected a bigint");
  if (value < min || value > max)
    refuse("out_of_range", path, `expected a bigint from ${min} to ${max}`);
  return value;
}

function oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value))
    return refuse("invalid_type", path, `expected one of ${allowed.join(", ")}`);
  return value as T;
}

function list(value: unknown, path: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value)) return refuse("invalid_type", path, "expected an array");
  if (value.length < min || value.length > max)
    refuse("out_of_range", path, `expected ${min} to ${max} entries`);
  return value;
}

function uniqueIds<T extends { readonly id: string }>(items: readonly T[], path: string): T[] {
  const seen = new Set<string>();
  items.forEach((item, i) => {
    if (seen.has(item.id)) refuse("duplicate_id", `${path}[${i}].id`, `duplicate ID ${item.id}`);
    seen.add(item.id);
  });
  return [...items];
}

type Ref = Readonly<{ id: string }> | Readonly<{ symbol: string }>;

function ref(value: unknown, path: string): Ref {
  if (isPlainRecord(value) && Object.hasOwn(value, "symbol")) {
    const r = exact(value, path, ["symbol"]);
    const symbol = str(r["symbol"], `${path}.symbol`, CHANGESET_MAX_ID_LENGTH);
    if (!SYMBOL.test(symbol)) refuse("invalid_type", `${path}.symbol`, "expected a symbol");
    return { symbol };
  }
  const r = exact(value, path, ["id"]);
  return { id: id(r["id"], `${path}.id`) };
}

function nullableRef(value: unknown, path: string): Ref | null {
  return value === null ? null : ref(value, path);
}

function plainValue(value: unknown, path: string, depth: number): unknown {
  if (depth > MAX_VALUE_DEPTH) refuse("out_of_range", path, `nesting exceeds ${MAX_VALUE_DEPTH}`);
  if (Array.isArray(value)) return value.map((v, i) => plainValue(v, `${path}[${i}]`, depth + 1));
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value))
      out[key] = plainValue(value[key], `${path}.${key}`, depth + 1);
    return out;
  }
  return value;
}

function inCatalog(
  value: string,
  catalog: readonly string[],
  code: ChangesetRefusalCode,
  path: string,
): string {
  if (!catalog.includes(value)) refuse(code, path, `${value} is not in the pack catalog`);
  return value;
}

function parseRule(value: unknown, path: string, input: ChangesetValidationInput): RuleDefinition {
  if (typeof value === "string")
    refuse("prompt_rule", path, "a rule is a typed RuleDefinition, never prose or a prompt");
  try {
    return validateRuleDefinition(value, input.commands, path);
  } catch (error) {
    if (error instanceof RuleValidationError)
      return refuse("invalid_rule", error.path, `${error.code}: ${reasonOf(error)}`);
    throw error;
  }
}

function parseRegion(value: unknown, path: string): SpatialRegion {
  try {
    return parseSpatialRegion(value, path);
  } catch (error) {
    if (error instanceof DomainValidationError)
      return refuse("invalid_region", error.path, reasonOf(error));
    throw error;
  }
}

function targetFields(
  target: ChangesetTarget,
  r: Record<string, unknown>,
  p: string,
  input: ChangesetValidationInput,
): Record<string, unknown> {
  const { pack } = input;
  switch (target) {
    case "entity":
      return {
        archetypeId: inCatalog(
          str(r["archetypeId"], `${p}.archetypeId`, CHANGESET_MAX_ID_LENGTH),
          pack.archetypes,
          "unknown_archetype",
          `${p}.archetypeId`,
        ),
        spaceId: ref(r["spaceId"], `${p}.spaceId`),
        locationId: nullableRef(r["locationId"], `${p}.locationId`),
      };
    case "component": {
      const componentType = str(r["componentType"], `${p}.componentType`, CHANGESET_MAX_ID_LENGTH);
      const componentVersion = int(
        r["componentVersion"],
        `${p}.componentVersion`,
        1,
        Number.MAX_SAFE_INTEGER,
      );
      inCatalog(
        `${componentType}@${componentVersion}`,
        pack.componentTypes,
        "unknown_component_type",
        `${p}.componentType`,
      );
      return {
        entityId: ref(r["entityId"], `${p}.entityId`),
        componentType,
        componentVersion,
        value: plainValue(r["value"], `${p}.value`, 1),
      };
    }
    case "relationship":
      return {
        kind: inCatalog(
          str(r["kind"], `${p}.kind`, CHANGESET_MAX_ID_LENGTH),
          pack.relationshipKinds,
          "unknown_relationship_kind",
          `${p}.kind`,
        ),
        fromId: ref(r["fromId"], `${p}.fromId`),
        toId: ref(r["toId"], `${p}.toId`),
      };
    case "rule":
      return { rule: parseRule(r["rule"], `${p}.rule`, input) };
    case "schedule": {
      const everyMs = big(r["everyMs"], `${p}.everyMs`, 1n, MAX_TIME);
      const offsetMs = big(r["offsetMs"], `${p}.offsetMs`, 0n, everyMs - 1n);
      const commandType = str(r["commandType"], `${p}.commandType`, CHANGESET_MAX_ID_LENGTH);
      const commandVersion = int(
        r["commandVersion"],
        `${p}.commandVersion`,
        1,
        Number.MAX_SAFE_INTEGER,
      );
      if (!input.commands.some((c) => c.type === commandType && c.version === commandVersion))
        refuse(
          "unknown_command",
          `${p}.commandType`,
          `${commandType}@${commandVersion} is not in the command catalog`,
        );
      return { everyMs, offsetMs, commandType, commandVersion };
    }
    case "space":
      return { region: parseRegion(r["region"], `${p}.region`) };
    case "portal":
      return {
        fromSpaceId: ref(r["fromSpaceId"], `${p}.fromSpaceId`),
        toSpaceId: ref(r["toSpaceId"], `${p}.toSpaceId`),
      };
    case "asset-binding":
      return {
        subjectId: ref(r["subjectId"], `${p}.subjectId`),
        assetId: inCatalog(
          str(r["assetId"], `${p}.assetId`, CHANGESET_MAX_ID_LENGTH),
          pack.assets,
          "unknown_asset",
          `${p}.assetId`,
        ),
      };
    case "policy-reference":
      return {
        policyRef: inCatalog(
          str(r["policyRef"], `${p}.policyRef`, CHANGESET_MAX_ID_LENGTH),
          pack.policies,
          "unknown_policy",
          `${p}.policyRef`,
        ),
      };
  }
}

/** The ID a rule or space operation carries must equal its definition's own ID. */
function ownId(target: ChangesetTarget, fields: Record<string, unknown>): string | undefined {
  if (target === "rule") return (fields["rule"] as RuleDefinition).id;
  if (target === "space") return (fields["region"] as SpatialRegion).regionId;
  return undefined;
}

function parseOperation(
  value: unknown,
  p: string,
  input: ChangesetValidationInput,
): Record<string, unknown> {
  if (!isPlainRecord(value)) return refuse("invalid_type", p, "expected an operation record");
  const action = oneOf(value["action"], `${p}.action`, CHANGESET_ACTIONS);
  if (action === "move") {
    const r = exact(value, p, [
      "opId",
      "action",
      "entityId",
      "toSpaceId",
      "toLocationId",
      "occupancy",
    ]);
    return {
      opId: id(r["opId"], `${p}.opId`),
      action,
      entityId: ref(r["entityId"], `${p}.entityId`),
      toSpaceId: ref(r["toSpaceId"], `${p}.toSpaceId`),
      toLocationId: nullableRef(r["toLocationId"], `${p}.toLocationId`),
      occupancy:
        r["occupancy"] === null
          ? null
          : oneOf(r["occupancy"], `${p}.occupancy`, ["carry", "evict"] as const),
    };
  }
  if (action === "seed") {
    const kind = oneOf(value["kind"], `${p}.kind`, ["resource", "environment"] as const);
    if (kind === "resource") {
      const r = exact(value, p, ["opId", "action", "kind", "entityId", "quantity"]);
      return {
        opId: id(r["opId"], `${p}.opId`),
        action,
        kind,
        entityId: ref(r["entityId"], `${p}.entityId`),
        quantity: big(r["quantity"], `${p}.quantity`, 1n, MAX_TIME),
      };
    }
    const r = exact(value, p, ["opId", "action", "kind", "field", "value"]);
    return {
      opId: id(r["opId"], `${p}.opId`),
      action,
      kind,
      field: oneOf(r["field"], `${p}.field`, ["weather.rainIntensity"] as const),
      value: int(r["value"], `${p}.value`, 0, 10_000),
    };
  }
  const target = oneOf(value["target"], `${p}.target`, CHANGESET_TARGETS);
  if (target === "rule" && typeof value["rule"] === "string")
    refuse("prompt_rule", `${p}.rule`, "a rule is a typed RuleDefinition, never prose or a prompt");
  const head = ["opId", "action", "target", "id"];
  if (action === "remove") {
    const r = exact(value, p, head);
    return { opId: id(r["opId"], `${p}.opId`), action, target, id: ref(r["id"], `${p}.id`) };
  }
  const r = exact(value, p, [
    ...head,
    ...(action === "create" ? ["symbol"] : []),
    ...TARGET_FIELDS[target],
  ]);
  const opId = id(r["opId"], `${p}.opId`);
  const fields = targetFields(target, r, p, input);
  const own = ownId(target, fields);
  if (action === "create") {
    const newId = id(r["id"], `${p}.id`);
    const symbolRaw = r["symbol"];
    let symbol: string | null = null;
    if (symbolRaw !== null) {
      symbol = str(symbolRaw, `${p}.symbol`, CHANGESET_MAX_ID_LENGTH);
      if (!SYMBOL.test(symbol)) refuse("invalid_type", `${p}.symbol`, "expected a symbol");
    }
    if (own !== undefined && own !== newId)
      refuse("invalid_type", `${p}.id`, `must equal the ${target}'s own ID ${own}`);
    return { opId, action, target, id: newId, symbol, ...fields };
  }
  const target_ = ref(r["id"], `${p}.id`);
  if (own !== undefined && !("id" in target_ && target_.id === own))
    refuse("invalid_type", `${p}.id`, `must be {id: ${own}}, the ${target}'s own ID`);
  return { opId, action, target, id: target_, ...fields };
}

interface Parsed {
  readonly index: number;
  readonly path: string;
  op: Record<string, unknown>;
}

function collect<T>(out: ChangesetRefusal[], fn: () => T): T | undefined {
  try {
    return fn();
  } catch (error) {
    if (error instanceof Refused) {
      out.push({ code: error.code, path: error.path, message: error.reason });
      return undefined;
    }
    throw error;
  }
}

/** Every forbidden or credential-bearing key anywhere in the input. */
function scanForbidden(value: unknown, path: string, out: ChangesetRefusal[]): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => scanForbidden(v, `${path}[${i}]`, out));
    return;
  }
  if (!isPlainRecord(value)) return;
  for (const key of Object.keys(value)) {
    const code = forbiddenCode(key);
    if (code !== undefined)
      out.push({
        code,
        path: `${path}.${key}`,
        message:
          code === "credential"
            ? "a changeset never carries credentials"
            : "a changeset never carries code, SQL, scripts or prompts",
      });
    else scanForbidden(value[key], `${path}.${key}`, out);
  }
}

function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}.`) || path.startsWith(`${prefix}[`);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

function subjectOf(op: Record<string, unknown>): string {
  if (op["action"] === "create") return op["id"] as string;
  if (op["action"] === "update" || op["action"] === "remove")
    return (op["id"] as { id: string }).id;
  if (op["action"] === "seed" && op["kind"] === "environment") return op["field"] as string;
  return (op["entityId"] as { id: string }).id;
}

function canonicalOrder(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const rank = (op: Record<string, unknown>): [number, number] => [
    CHANGESET_ACTIONS.indexOf(op["action"] as never),
    op["target"] === undefined ? -1 : CHANGESET_TARGETS.indexOf(op["target"] as never),
  ];
  const [aa, at] = rank(a);
  const [ba, bt] = rank(b);
  return (
    aa - ba ||
    at - bt ||
    compareUtf16(subjectOf(a), subjectOf(b)) ||
    compareUtf16(a["opId"] as string, b["opId"] as string)
  );
}

function sameHeads(a: readonly ChangesetHead[], b: readonly ChangesetHead[]): boolean {
  return (
    a.length === b.length &&
    a.every((h, i) => h.partitionId === b[i]!.partitionId && h.revision === b[i]!.revision)
  );
}

function grantOf(op: Record<string, unknown>): string {
  const key = (op["target"] ?? op["action"]) as keyof typeof CHANGESET_GRANTS;
  return CHANGESET_GRANTS[key];
}

/** Rule A reaches rule B when one of A's intent commands may cause B's trigger. */
function ruleCycle(rules: readonly Parsed[], effects: readonly ChangesetCommandEffect[]) {
  const defs = rules.map((r) => r.op["rule"] as RuleDefinition);
  const reaches = (from: RuleDefinition, to: RuleDefinition): boolean =>
    from.intents.some((intent) => {
      const effect = effects.find(
        (e) => e.type === intent.commandType && e.version === intent.commandVersion,
      );
      if (effect === undefined) return false;
      const t = to.trigger;
      if (t.kind === "event")
        return effect.emits.some(
          (e) => e.eventType === t.eventType && e.eventVersion === t.eventVersion,
        );
      if (t.kind === "geofence") return effect.moves;
      if (t.kind === "threshold") return effect.quantities.includes(t.quantity);
      return false;
    });
  const edges = defs.map((from) => defs.flatMap((to, j) => (reaches(from, to) ? [j] : [])));
  // Depth-first search in canonical order; the first rule found on a cycle is reported.
  const state = new Array<0 | 1 | 2>(defs.length).fill(0);
  const stack: number[] = [];
  const visit = (i: number): number[] | undefined => {
    state[i] = 1;
    stack.push(i);
    for (const j of edges[i]!) {
      if (state[j] === 1) return stack.slice(stack.indexOf(j));
      if (state[j] === 0) {
        const found = visit(j);
        if (found !== undefined) return found;
      }
    }
    stack.pop();
    state[i] = 2;
    return undefined;
  };
  for (let i = 0; i < defs.length; i += 1) {
    if (state[i] !== 0) continue;
    const cycle = visit(i);
    if (cycle !== undefined) return cycle.map((k) => rules[k]!);
  }
  return undefined;
}

/**
 * Validates an untrusted changeset against a declared base. Pure and total for any input value:
 * it returns `refused` with every problem found, or the normalized changeset with its hash, which
 * is `applicable` only when every question is answered. Invalid caller input (`input`) throws.
 */
export function validateWorldChangeset(
  value: unknown,
  input: ChangesetValidationInput,
): WorldChangesetValidation {
  const { world } = input;
  if (
    !input.heads.some((h) => h.partitionId === world.partitionId && h.revision === world.revision)
  )
    throw new DomainValidationError("input.heads", "must contain the world's partition revision");
  const refused = (refusals: readonly ChangesetRefusal[]): WorldChangesetValidation =>
    deepFreeze({ status: "refused", refusals: [...refusals] });

  let data: unknown;
  try {
    data = immutableCopy(value, ROOT);
  } catch (error) {
    const path = error instanceof DomainValidationError ? error.path : ROOT;
    return refused([{ code: "invalid_type", path, message: "expected plain data" }]);
  }
  const bytes = new TextEncoder().encode(canonicalSerialize(data)).length;
  if (bytes > CHANGESET_MAX_BYTES)
    return refused([
      { code: "too_large", path: ROOT, message: `${bytes} bytes exceed ${CHANGESET_MAX_BYTES}` },
    ]);

  const forbidden: ChangesetRefusal[] = [];
  scanForbidden(data, ROOT, forbidden);
  const out: ChangesetRefusal[] = [];
  if (!isPlainRecord(data))
    return refused([{ code: "invalid_type", path: ROOT, message: "expected a record" }]);
  const r = exact(
    data,
    ROOT,
    [
      "changesetId",
      "source",
      "base",
      "intentSummary",
      "assumptions",
      "questions",
      "operations",
      "requiredGrants",
      "expectedEffects",
      "risks",
      "compiler",
    ],
    out,
  );
  const at = (field: string) => `${ROOT}.${field}`;
  const has = (field: string) => Object.hasOwn(r, field);
  const field = <T>(name: string, fn: (v: unknown, p: string) => T): T | undefined =>
    has(name) ? collect(out, () => fn(r[name], at(name))) : undefined;

  const changesetId = field("changesetId", id);
  const source = field("source", (v, p) => {
    const s = exact(v, p, ["kind", "authorRef"]);
    return {
      kind: oneOf(s["kind"], `${p}.kind`, ["hand-authored", "compiler"] as const),
      authorRef: id(s["authorRef"], `${p}.authorRef`),
    };
  });
  const base = field("base", (v, p) => {
    const b = exact(v, p, ["timelineId", "heads"]);
    const heads = list(b["heads"], `${p}.heads`, 1, CHANGESET_MAX_LIST).map((h, i) => {
      const hp = `${p}.heads[${i}]`;
      const e = exact(h, hp, ["partitionId", "revision"]);
      return {
        partitionId: id(e["partitionId"], `${hp}.partitionId`),
        revision: big(e["revision"], `${hp}.revision`, 0n, (1n << 63n) - 1n),
      };
    });
    heads.forEach((h, i) => {
      if (i > 0 && compareUtf16(heads[i - 1]!.partitionId, h.partitionId) >= 0)
        refuse("invalid_type", `${p}.heads[${i}].partitionId`, "heads must be strictly ordered");
    });
    return { timelineId: id(b["timelineId"], `${p}.timelineId`), heads };
  });
  const intentSummary = field("intentSummary", (v, p) => str(v, p, CHANGESET_MAX_SUMMARY_LENGTH));
  const assumptions = field("assumptions", (v, p) =>
    uniqueIds(
      list(v, p, 0, CHANGESET_MAX_LIST).map((a, i) => {
        const e = exact(a, `${p}[${i}]`, ["id", "text"]);
        return {
          id: id(e["id"], `${p}[${i}].id`),
          text: str(e["text"], `${p}[${i}].text`, CHANGESET_MAX_TEXT_LENGTH),
        };
      }),
      p,
    ),
  );
  const questions = field("questions", (v, p) =>
    uniqueIds(
      list(v, p, 0, CHANGESET_MAX_LIST).map((q, i) => {
        const qp = `${p}[${i}]`;
        const e = exact(q, qp, ["id", "text", "options", "answer"]);
        const options = uniqueIds(
          list(e["options"], `${qp}.options`, 2, CHANGESET_MAX_OPTIONS).map((o, j) => {
            const oe = exact(o, `${qp}.options[${j}]`, ["id", "label"]);
            return {
              id: id(oe["id"], `${qp}.options[${j}].id`),
              label: str(oe["label"], `${qp}.options[${j}].label`, CHANGESET_MAX_TEXT_LENGTH),
            };
          }),
          `${qp}.options`,
        );
        const a = e["answer"];
        let answer: { optionId: string; note: string | null } | null = null;
        if (typeof a === "string")
          refuse("question_free_text", `${qp}.answer`, "answer by option ID, not free text");
        if (a !== null) {
          if (isPlainRecord(a) && (a["optionId"] === null || !Object.hasOwn(a, "optionId")))
            refuse("question_free_text", `${qp}.answer.optionId`, "a note alone is no answer");
          const ae = exact(a, `${qp}.answer`, ["optionId", "note"]);
          const optionId = id(ae["optionId"], `${qp}.answer.optionId`);
          if (!options.some((o) => o.id === optionId))
            refuse(
              "question_unknown_option",
              `${qp}.answer.optionId`,
              `${optionId} is not an option of this question`,
            );
          const note =
            ae["note"] === null
              ? null
              : str(ae["note"], `${qp}.answer.note`, CHANGESET_MAX_TEXT_LENGTH);
          answer = { optionId, note };
        }
        return {
          id: id(e["id"], `${qp}.id`),
          text: str(e["text"], `${qp}.text`, CHANGESET_MAX_TEXT_LENGTH),
          options,
          answer,
        };
      }),
      p,
    ),
  );

  const parsed: Parsed[] = [];
  let operationsOk = false;
  if (has("operations")) {
    const ops = r["operations"];
    if (!Array.isArray(ops))
      out.push({ code: "invalid_type", path: at("operations"), message: "expected an array" });
    else if (ops.length > CHANGESET_MAX_OPERATIONS)
      out.push({
        code: "too_many_operations",
        path: at("operations"),
        message: `${ops.length} operations exceed ${CHANGESET_MAX_OPERATIONS}`,
      });
    else {
      operationsOk = true;
      ops.forEach((raw, index) => {
        const path = `${at("operations")}[${index}]`;
        const op = collect(out, () => parseOperation(raw, path, input));
        if (op === undefined) operationsOk = false;
        else parsed.push({ index, path, op });
      });
    }
  }

  const requiredGrants = field("requiredGrants", (v, p) => {
    const known = new Set<string>(Object.values(CHANGESET_GRANTS));
    const grants = list(v, p, 0, CHANGESET_MAX_LIST).map((g, i) => {
      const e = exact(g, `${p}[${i}]`, ["grant"]);
      const grant = str(e["grant"], `${p}[${i}].grant`, CHANGESET_MAX_ID_LENGTH);
      if (!known.has(grant)) refuse("grant_unknown", `${p}[${i}].grant`, `unknown grant ${grant}`);
      return { grant };
    });
    grants.forEach((g, i) => {
      if (grants.findIndex((o) => o.grant === g.grant) !== i)
        refuse("duplicate_id", `${p}[${i}].grant`, `duplicate grant ${g.grant}`);
    });
    return grants;
  });
  const expectedEffects = field("expectedEffects", (v, p) =>
    uniqueIds(
      list(v, p, 0, CHANGESET_MAX_LIST).map((x, i) => {
        const e = exact(x, `${p}[${i}]`, ["id", "summary", "operationIds"]);
        return {
          id: id(e["id"], `${p}[${i}].id`),
          summary: str(e["summary"], `${p}[${i}].summary`, CHANGESET_MAX_TEXT_LENGTH),
          operationIds: list(
            e["operationIds"],
            `${p}[${i}].operationIds`,
            1,
            CHANGESET_MAX_OPERATIONS,
          ).map((o, j) => id(o, `${p}[${i}].operationIds[${j}]`)),
        };
      }),
      p,
    ),
  );
  const risks = field("risks", (v, p) =>
    uniqueIds(
      list(v, p, 0, CHANGESET_MAX_LIST).map((x, i) => {
        const e = exact(x, `${p}[${i}]`, ["id", "level", "summary"]);
        return {
          id: id(e["id"], `${p}[${i}].id`),
          level: oneOf(e["level"], `${p}[${i}].level`, ["low", "medium", "high"] as const),
          summary: str(e["summary"], `${p}[${i}].summary`, CHANGESET_MAX_TEXT_LENGTH),
        };
      }),
      p,
    ),
  );
  const compiler = field("compiler", (v, p) => {
    const e = exact(v, p, ["name", "version"]);
    return {
      name: id(e["name"], `${p}.name`),
      version: str(e["version"], `${p}.version`, CHANGESET_MAX_ID_LENGTH),
    };
  });

  // The declared base must be the timeline's current head vector: never a silent re-resolve.
  if (base !== undefined) {
    if (base.timelineId !== world.timelineId)
      out.push({
        code: "base_mismatch",
        path: at("base.timelineId"),
        message: `the base timeline is ${world.timelineId}`,
      });
    else if (!sameHeads(base.heads, input.heads))
      out.push({
        code: "base_mismatch",
        path: at("base.heads"),
        message: "the declared head vector is not the timeline's current head vector",
      });
  }

  // Duplicate operation IDs, symbols and created IDs.
  const opIds = new Set<string>();
  const symbols = new Map<string, Parsed>();
  const created = new Map<ChangesetTarget, Set<string>>(
    CHANGESET_TARGETS.map((t) => [t, new Set()]),
  );
  for (const p of parsed) {
    const op = p.op;
    collect(out, () => {
      const opId = op["opId"] as string;
      if (opIds.has(opId)) refuse("duplicate_id", `${p.path}.opId`, `duplicate opId ${opId}`);
      opIds.add(opId);
      if (op["action"] !== "create") return;
      const target = op["target"] as ChangesetTarget;
      const symbol = op["symbol"] as string | null;
      if (symbol !== null) {
        if (symbols.has(symbol))
          refuse("duplicate_id", `${p.path}.symbol`, `duplicate symbol ${symbol}`);
        symbols.set(symbol, p);
      }
      const ids = created.get(target)!;
      if (ids.has(op["id"] as string))
        refuse("duplicate_id", `${p.path}.id`, `${target} ${op["id"]} is created twice`);
      ids.add(op["id"] as string);
    });
  }

  const regionIds = (world.spatialRegions ?? []).map((region) => region.regionId);
  const existing: Readonly<Record<ChangesetTarget, ReadonlySet<string>>> = {
    entity: new Set(world.entities.map((e) => e.objectId)),
    component: new Set(input.pack.components),
    relationship: new Set(input.pack.relationships),
    rule: new Set(input.pack.rules),
    schedule: new Set(input.pack.schedules),
    space: new Set([...regionIds, ...world.entities.map((e) => e.spaceId)]),
    portal: new Set(world.entities.filter((e) => e.portal !== undefined).map((e) => e.objectId)),
    "asset-binding": new Set(input.pack.assetBindings),
    "policy-reference": new Set(input.pack.policySlots),
  };
  const knows = (kind: ChangesetTarget, objectId: string) =>
    existing[kind].has(objectId) || created.get(kind)!.has(objectId);

  const resolve = (value: Ref, kind: ChangesetTarget, path: string): { id: string } => {
    if ("symbol" in value) {
      const target = symbols.get(value.symbol);
      if (target === undefined || target.op["target"] !== kind)
        return refuse(
          "unknown_symbol",
          `${path}.symbol`,
          `no ${kind} is created as ${value.symbol}`,
        );
      return { id: target.op["id"] as string };
    }
    if (!knows(kind, value.id))
      refuse("unknown_reference", `${path}.id`, `no ${kind} ${value.id} in the base or changeset`);
    return { id: value.id };
  };

  // References, rule references and occupancy, one refusal per operation.
  const occupied = (objectId: string) =>
    world.entities.some((e) => e.locationId === objectId && e.objectId !== objectId);
  const resolved: Parsed[] = [];
  for (const p of parsed) {
    const ok = collect(out, () => {
      const op: Record<string, unknown> = { ...p.op };
      if (op["action"] === "create") {
        const target = op["target"] as ChangesetTarget;
        if (existing[target].has(op["id"] as string))
          refuse("already_exists", `${p.path}.id`, `${target} ${op["id"]} already exists`);
      } else if (op["action"] === "update" || op["action"] === "remove") {
        op["id"] = resolve(op["id"] as Ref, op["target"] as ChangesetTarget, `${p.path}.id`);
      }
      for (const [key, kind] of Object.entries(REF_KIND)) {
        if (op[key] !== undefined && op[key] !== null)
          op[key] = resolve(op[key] as Ref, kind, `${p.path}.${key}`);
      }
      if (op["target"] === "rule" && op["action"] !== "remove") {
        const trigger = (op["rule"] as RuleDefinition).trigger;
        const rp = `${p.path}.rule.trigger`;
        if (trigger.kind === "geofence" && !knows("space", trigger.regionId))
          refuse("unknown_reference", `${rp}.regionId`, `no space ${trigger.regionId}`);
        if (
          (trigger.kind === "geofence" || trigger.kind === "threshold") &&
          trigger.objectId !== null &&
          !knows("entity", trigger.objectId)
        )
          refuse("unknown_reference", `${rp}.objectId`, `no entity ${trigger.objectId}`);
      }
      if (op["action"] === "move" && op["occupancy"] === null) {
        const entityId = (op["entityId"] as { id: string }).id;
        const location = op["toLocationId"] as { id: string } | null;
        if (occupied(entityId))
          refuse("occupancy_required", `${p.path}.occupancy`, `${entityId} is occupied`);
        if (location !== null && occupied(location.id))
          refuse("occupancy_required", `${p.path}.occupancy`, `${location.id} is occupied`);
      }
      return op;
    });
    if (ok !== undefined) resolved.push({ ...p, op: ok });
  }

  // Static cycle check across the changeset's own rules: refused, never budgeted.
  const rules = resolved
    .filter((p) => p.op["target"] === "rule" && p.op["action"] !== "remove")
    .sort((a, b) => canonicalOrder(a.op, b.op));
  const cycle = ruleCycle(rules, input.commandEffects);
  if (cycle !== undefined)
    out.push({
      code: "rule_cycle",
      path: `${cycle[0]!.path}.rule`,
      message: `rules trigger each other: ${cycle.map((c) => (c.op["rule"] as RuleDefinition).id).join(" -> ")}`,
    });

  // Grants: exactly the set the operations need.
  if (requiredGrants !== undefined && operationsOk) {
    const declared = new Set(requiredGrants.map((g) => g.grant));
    const needed = new Set<string>();
    for (const p of parsed) {
      const grant = grantOf(p.op);
      if (!declared.has(grant) && !needed.has(grant))
        out.push({
          code: "grant_missing",
          path: p.path,
          message: `needs ${grant}, which requiredGrants does not declare`,
        });
      needed.add(grant);
    }
    requiredGrants.forEach((g, i) => {
      if (!needed.has(g.grant))
        out.push({
          code: "grant_unneeded",
          path: `${at("requiredGrants")}[${i}].grant`,
          message: `no operation needs ${g.grant}`,
        });
    });
  }

  if (expectedEffects !== undefined && operationsOk)
    expectedEffects.forEach((e, i) =>
      e.operationIds.forEach((opId, j) => {
        if (!opIds.has(opId))
          out.push({
            code: "unknown_reference",
            path: `${at("expectedEffects")}[${i}].operationIds[${j}]`,
            message: `no operation ${opId}`,
          });
      }),
    );

  // Forbidden content is reported once, at its own path; other refusals under it are dropped.
  const all = [...forbidden, ...out.filter((x) => !forbidden.some((f) => under(x.path, f.path)))];
  if (all.length > 0 || !operationsOk) return refused(all);

  const operations = resolved
    .map((p) => p.op)
    .sort(canonicalOrder) as unknown as NormalizedOperation[];
  const changeset = {
    changesetId: changesetId!,
    source: source!,
    base: base!,
    intentSummary: intentSummary!,
    assumptions: assumptions!,
    questions: questions!,
    operations,
    requiredGrants: requiredGrants!,
    expectedEffects: expectedEffects!,
    risks: risks!,
    compiler: compiler!,
  } satisfies NormalizedChangeset;
  const changesetHash = `sha256:${sha256Hex(
    new TextEncoder().encode(
      canonicalSerialize({ schemaVersion: CHANGESET_SCHEMA_VERSION, changeset }),
    ),
  )}`;
  const unanswered = questions!.filter((q) => q.answer === null).map((q) => q.id);
  return deepFreeze({
    status: unanswered.length === 0 ? "applicable" : "needs_answers",
    changeset,
    changesetHash,
    unanswered,
  });
}
