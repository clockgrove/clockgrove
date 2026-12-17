import { fail } from "./errors.js";
import { exact, text } from "./validation/shape.js";

const actions = [
  "pickup",
  "drop",
  "give",
  "moveWithinSpace",
  "crossSpace",
  "placeInContainer",
  "removeFromContainer",
] as const;
const scopes = ["world", "space", "role", "persona", "archetype", "object"] as const;
const values = ["inherit", "allow", "deny"] as const;

export interface MobilityPolicyBinding {
  readonly policyId: string;
  readonly policyVersion: string;
  readonly scopeType: (typeof scopes)[number];
  readonly scopeId: string;
  readonly rules: Readonly<Partial<Record<(typeof actions)[number], (typeof values)[number]>>>;
}

export interface VisitorMobility {
  readonly archetypes: readonly {
    readonly id: string;
    readonly mobility: "anchored" | "space" | "world";
    readonly container?: { readonly open: boolean };
  }[];
  readonly acceptsGifts: readonly string[];
  readonly bindings: readonly MobilityPolicyBinding[];
}

function choice<const T extends string>(value: unknown, options: readonly T[], path: string): T {
  return (
    options.find((option) => option === value) ??
    fail("INVALID_POLICY", path, "unknown mobility value")
  );
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail("INVALID_POLICY", path, "expected an array");
  return value;
}

function unique(value: unknown, path: string, seen: Set<string>): string {
  const id = text(value, path, "INVALID_POLICY");
  if (seen.has(id)) fail("INVALID_POLICY", path, "duplicate mobility key");
  seen.add(id);
  return id;
}

function container(value: unknown, path: string) {
  const { open } = exact(value, ["open"], [], path, "INVALID_POLICY");
  if (typeof open !== "boolean") fail("INVALID_POLICY", `${path}.open`, "expected a boolean");
  return { open };
}

export function parseVisitorMobility(
  value: unknown,
  path: string,
  spaces: ReadonlySet<string>,
  entities: ReadonlySet<string>,
): VisitorMobility {
  const policy = exact(
    value,
    ["archetypes", "acceptsGifts", "bindings"],
    [],
    path,
    "INVALID_POLICY",
  );
  const ids = new Set<string>();
  const archetypes = list(policy.archetypes, `${path}.archetypes`).map((item, i) => {
    const loc = `${path}.archetypes[${i}]`;
    const record = exact(item, ["id", "mobility"], ["container"], loc, "INVALID_POLICY");
    return {
      id: unique(record.id, `${loc}.id`, ids),
      mobility: choice(record.mobility, ["anchored", "space", "world"], `${loc}.mobility`),
      ...(Object.hasOwn(record, "container")
        ? { container: container(record.container, `${loc}.container`) }
        : {}),
    };
  });
  const recipients = new Set<string>();
  const acceptsGifts = list(policy.acceptsGifts, `${path}.acceptsGifts`).map((item, i) => {
    const loc = `${path}.acceptsGifts[${i}]`;
    const id = unique(item, loc, recipients);
    if (!entities.has(id)) fail("INVALID_POLICY", loc, "expected a visitor entity");
    return id;
  });
  const targets = new Set<string>();
  const references = { space: spaces, object: entities, archetype: ids };
  const bindings = list(policy.bindings, `${path}.bindings`).map(
    (item, i): MobilityPolicyBinding => {
      const loc = `${path}.bindings[${i}]`;
      const record = exact(
        item,
        ["policyId", "policyVersion", "scopeType", "scopeId", "rules"],
        [],
        loc,
        "INVALID_POLICY",
      );
      const scopeType = choice(record.scopeType, scopes, `${loc}.scopeType`);
      const scopeId = text(record.scopeId, `${loc}.scopeId`, "INVALID_POLICY");
      if (
        (scopeType === "space" || scopeType === "object" || scopeType === "archetype") &&
        !references[scopeType].has(scopeId)
      )
        fail("INVALID_POLICY", `${loc}.scopeId`, "unknown mobility target");
      const target = scopeType === "world" ? "world" : `${scopeType}:${scopeId}`;
      if (targets.has(target))
        fail("INVALID_POLICY", `${loc}.scopeId`, "duplicate mobility target");
      targets.add(target);
      const raw = exact(record.rules, [], actions, `${loc}.rules`, "INVALID_POLICY");
      const rules: Partial<Record<(typeof actions)[number], (typeof values)[number]>> = {};
      for (const action of actions) {
        if (Object.hasOwn(raw, action))
          rules[action] = choice(raw[action], values, `${loc}.rules.${action}`);
      }
      return {
        policyId: text(record.policyId, `${loc}.policyId`, "INVALID_POLICY"),
        policyVersion: text(record.policyVersion, `${loc}.policyVersion`, "INVALID_POLICY"),
        scopeType,
        scopeId,
        rules,
      };
    },
  );
  if (!targets.has("world")) fail("INVALID_POLICY", `${path}.bindings`, "expected a world default");
  return { archetypes, acceptsGifts, bindings };
}
