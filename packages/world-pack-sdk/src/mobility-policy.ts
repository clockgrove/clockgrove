import { fail, readEach, readTogether, writtenIds } from "./errors.js";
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
    readonly container?: { readonly open: boolean; readonly placement?: "on" | "in" };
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
  const { open, placement } = exact(value, ["open"], ["placement"], path, "INVALID_POLICY");
  if (typeof open !== "boolean") fail("INVALID_POLICY", `${path}.open`, "expected a boolean");
  return {
    open,
    ...(placement !== undefined && {
      placement: choice(placement, ["on", "in"], `${path}.placement`),
    }),
  };
}

export function parseVisitorMobility(
  value: unknown,
  path: string,
  spaces: ReadonlySet<string>,
  entities: ReadonlySet<string>,
): VisitorMobility {
  return readTogether<VisitorMobility>((attempt, report) => {
    const needed = ["archetypes", "acceptsGifts", "bindings"];
    const policy = exact(value, needed, [], path, "INVALID_POLICY", report);
    const each = <T>(key: string, read: (item: unknown, at: string) => T) =>
      attempt(() =>
        readEach(list(policy[key], `${path}.${key}`), (item, i) =>
          read(item, `${path}.${key}[${i}]`),
        ),
      );
    const ids = new Set<string>();
    const archetypes = each("archetypes", (item, loc) =>
      readTogether<VisitorMobility["archetypes"][number]>((attempt, tell) => {
        const record = exact(item, ["id", "mobility"], ["container"], loc, "INVALID_POLICY", tell);
        const kinds = ["anchored", "space", "world"] as const;
        const holds = Object.hasOwn(record, "container")
          ? attempt(() => container(record.container, `${loc}.container`))
          : undefined;
        return {
          id: attempt(() => unique(record.id, `${loc}.id`, ids)),
          mobility: attempt(() => choice(record.mobility, kinds, `${loc}.mobility`)),
          ...(holds && { container: holds }),
        };
      }),
    );
    const recipients = new Set<string>();
    const acceptsGifts = each("acceptsGifts", (item, loc) => {
      const id = unique(item, loc, recipients);
      if (!entities.has(id)) fail("INVALID_POLICY", loc, "expected a visitor entity");
      return id;
    });
    const targets = new Set<string>();
    const kinds = archetypes ? ids : writtenIds(policy.archetypes);
    const references = { space: spaces, object: entities, archetype: kinds };
    const bindings = each("bindings", (item, loc) =>
      readTogether<MobilityPolicyBinding>((attempt, tell) => {
        const needed = ["policyId", "policyVersion", "scopeType", "scopeId", "rules"];
        const record = exact(item, needed, [], loc, "INVALID_POLICY", tell);
        const words = (key: string) =>
          attempt(() => text(record[key], `${loc}.${key}`, "INVALID_POLICY"));
        const scopeType = attempt(() => choice(record.scopeType, scopes, `${loc}.scopeType`));
        const scopeId = words("scopeId");
        if (scopeType && scopeId !== undefined) {
          if (
            (scopeType === "space" || scopeType === "object" || scopeType === "archetype") &&
            !references[scopeType].has(scopeId)
          )
            tell("INVALID_POLICY", `${loc}.scopeId`, "unknown mobility target");
          const target = `${scopeType}:${scopeType === "world" ? "" : scopeId}`;
          if (targets.has(target))
            tell("INVALID_POLICY", `${loc}.scopeId`, "duplicate mobility target");
          targets.add(target);
        }
        const readRules = () =>
          readTogether<Partial<Record<(typeof actions)[number], (typeof values)[number]>>>(
            (attempt, tell) => {
              const at = `${loc}.rules`;
              const raw = exact(record.rules, [], actions, at, "INVALID_POLICY", tell);
              const rules: Partial<Record<(typeof actions)[number], (typeof values)[number]>> = {};
              for (const action of actions) {
                if (!Object.hasOwn(raw, action)) continue;
                const rule = attempt(() => choice(raw[action], values, `${at}.${action}`));
                if (rule) rules[action] = rule;
              }
              return rules;
            },
          );
        return {
          policyId: words("policyId"),
          policyVersion: words("policyVersion"),
          scopeType,
          scopeId,
          rules: attempt(readRules),
        };
      }),
    );
    if (bindings && !targets.has("world:"))
      report("INVALID_POLICY", `${path}.bindings`, "expected a world default");
    return { archetypes, acceptsGifts, bindings };
  });
}
