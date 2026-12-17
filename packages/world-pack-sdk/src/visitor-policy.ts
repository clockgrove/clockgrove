import { fail } from "./errors.js";
import { parseVisitorMobility, type VisitorMobility } from "./mobility-policy.js";
import { validatePhrase } from "./perception-description.js";
import { deepFreeze } from "./validation/collections.js";
import { exact, type Rec, text } from "./validation/shape.js";

export const VISITOR_POLICY_TYPE = "clockgrove.visitor-policy";

interface Description {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

const uses = ["strike", "open", "pry", "consume"] as const;
type ObjectUse = (typeof uses)[number];

interface VisitorEntity extends Description {
  readonly toolUses?: readonly ObjectUse[];
  readonly targetUses?: readonly ObjectUse[];
  readonly visitorUses?: readonly ObjectUse[];
}

export interface VisitorPolicy {
  readonly type: typeof VISITOR_POLICY_TYPE;
  readonly schemaVersion: 1;
  readonly entrySpaceId: string;
  readonly spaces: readonly (Description & {
    readonly exits: readonly { readonly name: string; readonly to: string }[];
    readonly denyEntry?: string;
  })[];
  readonly mobility?: VisitorMobility;
  readonly entities: readonly VisitorEntity[];
  readonly eventPhrasing?: readonly { readonly type: string; readonly text: string }[];
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail("INVALID_POLICY", path, "expected an array");
  return value;
}

function unique(value: unknown, path: string, seen: Set<string>): string {
  const key = text(value, path, "INVALID_POLICY");
  if (seen.has(key)) fail("INVALID_POLICY", path, "duplicate visitor policy key");
  seen.add(key);
  return key;
}

function useList(value: unknown, path: string, allowed: readonly ObjectUse[] = uses): ObjectUse[] {
  const entries = list(value, path);
  if (!entries.length) fail("INVALID_POLICY", path, "expected at least one use");
  const seen = new Set<string>();
  return entries.map((item, i) => {
    const at = `${path}[${i}]`;
    const name = unique(item, at, seen);
    const use = allowed.find((verb) => verb === name);
    if (!use) fail("INVALID_POLICY", at, "unknown use or use unavailable on this target");
    return use;
  });
}

function description(record: Rec, path: string, ids: Set<string>): Description {
  return {
    id: unique(record.id, `${path}.id`, ids),
    name: text(record.name, `${path}.name`, "INVALID_POLICY"),
    description: text(record.description, `${path}.description`, "INVALID_POLICY"),
  };
}

/** Parse installed policy bytes after decodeResource. Pack validation checks manifest references. */
export function parseVisitorPolicy(value: unknown, path = "visitorPolicy"): VisitorPolicy {
  const policy = exact(
    value,
    ["type", "schemaVersion", "entrySpaceId", "spaces", "entities"],
    ["mobility", "eventPhrasing"],
    path,
    "INVALID_POLICY",
  );
  if (policy.type !== VISITOR_POLICY_TYPE)
    fail("INVALID_POLICY", `${path}.type`, "expected visitor policy");
  if (policy.schemaVersion !== 1)
    fail("INVALID_POLICY", `${path}.schemaVersion`, "expected visitor policy schema version 1");
  const entrySpaceId = text(policy.entrySpaceId, `${path}.entrySpaceId`, "INVALID_POLICY");
  const fields = ["id", "name", "description"];
  const spaceIds = new Set<string>();
  const spaces = list(policy.spaces, `${path}.spaces`).map((raw, i) => {
    const at = `${path}.spaces[${i}]`;
    const space = exact(raw, [...fields, "exits"], ["denyEntry"], at, "INVALID_POLICY");
    const names = new Set<string>();
    return {
      ...description(space, at, spaceIds),
      ...(Object.hasOwn(space, "denyEntry")
        ? { denyEntry: text(space.denyEntry, `${at}.denyEntry`, "INVALID_POLICY") }
        : {}),
      exits: list(space.exits, `${at}.exits`).map((item, j) => {
        const loc = `${at}.exits[${j}]`;
        const exit = exact(item, ["name", "to"], [], loc, "INVALID_POLICY");
        return {
          name: unique(exit.name, `${loc}.name`, names),
          to: text(exit.to, `${loc}.to`, "INVALID_POLICY"),
        };
      }),
    };
  });
  if (!spaces.some((space) => space.id === entrySpaceId && space.denyEntry === undefined))
    fail("INVALID_POLICY", `${path}.entrySpaceId`, "entry must name an open visitor space");
  spaces.forEach((space, i) => {
    space.exits.forEach((exit, j) => {
      if (!spaceIds.has(exit.to))
        fail(
          "INVALID_POLICY",
          `${path}.spaces[${i}].exits[${j}].to`,
          "exit must lead to a listed visitor space",
        );
    });
  });
  const entityIds = new Set<string>();
  const entities = list(policy.entities, `${path}.entities`).map((raw, i) => {
    const at = `${path}.entities[${i}]`;
    const entity = exact(
      raw,
      fields,
      ["toolUses", "targetUses", "visitorUses"],
      at,
      "INVALID_POLICY",
    );
    const targetUses = Object.hasOwn(entity, "targetUses")
      ? useList(entity.targetUses, `${at}.targetUses`)
      : undefined;
    return {
      ...description(entity, at, entityIds),
      ...(Object.hasOwn(entity, "toolUses")
        ? { toolUses: useList(entity.toolUses, `${at}.toolUses`) }
        : {}),
      ...(targetUses ? { targetUses } : {}),
      ...(Object.hasOwn(entity, "visitorUses")
        ? { visitorUses: useList(entity.visitorUses, `${at}.visitorUses`, targetUses ?? []) }
        : {}),
    };
  });
  const types = new Set<string>();
  const eventPhrasing = Object.hasOwn(policy, "eventPhrasing")
    ? list(policy.eventPhrasing, `${path}.eventPhrasing`).map((raw, i) => {
        const at = `${path}.eventPhrasing[${i}]`;
        const phrase = exact(raw, ["type", "text"], [], at, "INVALID_POLICY");
        const type = unique(phrase.type, `${at}.type`, types);
        const wording = text(phrase.text, `${at}.text`, "INVALID_POLICY");
        validatePhrase(wording, `${at}.text`);
        return { type, text: wording };
      })
    : undefined;
  return deepFreeze<VisitorPolicy>({
    type: VISITOR_POLICY_TYPE,
    schemaVersion: 1,
    entrySpaceId,
    spaces,
    entities,
    ...(Object.hasOwn(policy, "mobility")
      ? { mobility: parseVisitorMobility(policy.mobility, `${path}.mobility`, spaceIds, entityIds) }
      : {}),
    ...(eventPhrasing === undefined ? {} : { eventPhrasing }),
  });
}
