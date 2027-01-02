import {
  ENTITY_FIELDS,
  EXIT_FIELDS,
  POLICY_KEYS,
  readPolicyFields,
  SPACE_FIELDS,
} from "./declaration-list.js";
import {
  checkGroup,
  fail,
  forEachEntry,
  isFaulty,
  PolicyConflicts,
  type Report,
  readEntries,
} from "./errors.js";
import { deepFreeze } from "./validation/collections.js";
import { checkLivingRoles } from "./validation/living-roles.js";
import { list, unique } from "./validation/policy-fields.js";
import { exact, nonNegativeInteger, type Rec, text } from "./validation/shape.js";
import { VisitorNames } from "./validation/visitor-names.js";

// A visitor policy's own shape: its spaces, the ways between them and its things. Whatever else a
// pack may say is typed and read in a file of `declarations/`, which adds its fields to these
// interfaces ([visitor declarations](../docs/visitor-declarations.md)).

export const VISITOR_POLICY_TYPE = "clockgrove.visitor-policy";

export interface NameReading {
  readonly proper?: true;
  readonly article?: string;
}

interface Description extends NameReading {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

/** The fields every thing has. A declaration's file adds any other. */
export type CoreEntityField = keyof Description;
export interface VisitorEntity extends Description {}

/** Decision: a week, so that a way there and back still fits an order's thirty days. */
const MAX_WAY_MINUTES = 10_080;

/**
 * What a passage allows a carrying visitor: how wide it is, the grams it bears, and a climb; and
 * whether it takes a second person: `high` a leg up, `steady` someone steadying it. `minutes` is the
 * world time it takes a character sent through it with an order.
 */
export interface VisitorWay {
  readonly width?: "tight" | "ordinary" | "wide";
  readonly bears?: number;
  readonly gapMm?: number;
  readonly covers?: readonly string[];
  readonly emptyHanded?: true;
  readonly climb?: true;
  readonly high?: true;
  readonly steady?: true;
  readonly minutes?: number;
}

/** The fields of a way out itself. A declaration's file adds any other. */
export type CoreExitField = "name" | "to" | "reverse" | "way";
export interface VisitorExit {
  readonly name: string;
  readonly to: string;
  readonly reverse?: string;
  readonly way?: VisitorWay;
}

function way(value: unknown, path: string): VisitorWay {
  const raw = exact(
    value,
    [],
    ["width", "bears", "gapMm", "covers", "emptyHanded", "climb", "high", "steady", "minutes"],
    path,
    "INVALID_POLICY",
  );
  if (Object.hasOwn(raw, "width") && !["tight", "ordinary", "wide"].includes(raw.width as string))
    fail("INVALID_POLICY", `${path}.width`, "expected tight, ordinary or wide");
  for (const flag of ["emptyHanded", "climb", "high", "steady"])
    if (Object.hasOwn(raw, flag) && raw[flag] !== true)
      fail("INVALID_POLICY", `${path}.${flag}`, `expected true; omit ${flag} otherwise`);
  let bears: number | undefined;
  if (Object.hasOwn(raw, "bears")) {
    bears = nonNegativeInteger(raw.bears, `${path}.bears`, "INVALID_POLICY");
    if (!bears) fail("INVALID_POLICY", `${path}.bears`, "expected positive grams");
  }
  const gapMm = Object.hasOwn(raw, "gapMm")
    ? nonNegativeInteger(raw.gapMm, path + ".gapMm", "INVALID_POLICY")
    : undefined;
  if (gapMm === 0) fail("INVALID_POLICY", path + ".gapMm", "expected positive millimetres");
  const covers = Object.hasOwn(raw, "covers")
    ? list(raw.covers, path + ".covers").map((id, i) =>
        text(id, path + ".covers[" + i + "]", "INVALID_POLICY"),
      )
    : undefined;
  if (covers?.length === 0) fail("INVALID_POLICY", path + ".covers", "expected covering things");
  let minutes: number | undefined;
  if (Object.hasOwn(raw, "minutes")) {
    minutes = nonNegativeInteger(raw.minutes, `${path}.minutes`, "INVALID_POLICY");
    if (!minutes || minutes > MAX_WAY_MINUTES)
      fail("INVALID_POLICY", `${path}.minutes`, "expected 1 to 10080 minutes");
  }
  return {
    ...(Object.hasOwn(raw, "width") && { width: raw.width as NonNullable<VisitorWay["width"]> }),
    ...(bears !== undefined && { bears }),
    ...(gapMm && { gapMm }),
    ...(covers && { covers }),
    ...(raw.emptyHanded === true && { emptyHanded: true as const }),
    ...(raw.climb === true && { climb: true as const }),
    ...(raw.high === true && { high: true as const }),
    ...(raw.steady === true && { steady: true as const }),
    ...(minutes !== undefined && { minutes }),
  };
}

/** The fields of a space itself. A declaration's file adds any other. */
export type CoreSpaceField = keyof Description | "exits" | "denyEntry";
export interface VisitorSpace extends Description {
  readonly exits: readonly VisitorExit[];
  readonly denyEntry?: string;
}

/** The fields every policy has. A declaration's file adds any other. */
export type CorePolicyField = "type" | "schemaVersion" | "entrySpaceId" | "spaces" | "entities";
export interface VisitorPolicy {
  readonly type: typeof VISITOR_POLICY_TYPE;
  readonly schemaVersion: 1;
  readonly entrySpaceId: string;
  readonly spaces: readonly VisitorSpace[];
  readonly entities: readonly VisitorEntity[];
}

/** Read the optional sentence form shared by visitors and generator items. */
export function readNameReading(record: Rec, path: string, report: Report): NameReading {
  if (Object.hasOwn(record, "proper") && record.proper !== true)
    report(
      "INVALID_POLICY",
      `${path}.proper`,
      "expected true; omit proper for a name that is not proper",
    );
  const proper = record.proper === true ? (true as const) : undefined;
  const article = Object.hasOwn(record, "article")
    ? checkGroup(report, () => text(record.article, `${path}.article`, "INVALID_POLICY"))
    : undefined;
  if (proper && article !== undefined)
    report("INVALID_POLICY", `${path}.article`, "a proper name takes no article");
  return {
    ...(proper && { proper }),
    ...(article !== undefined && { article }),
  };
}

function description(
  record: Rec,
  path: string,
  ids: Set<string>,
  report: Report,
  spelled: boolean,
): Description {
  const id = text(record.id, `${path}.id`, "INVALID_POLICY");
  checkGroup(report, () => unique(id, `${path}.id`, ids));
  const words = (key: string) =>
    checkGroup(report, () => text(record[key], `${path}.${key}`, "INVALID_POLICY"));
  const name = (spelled ? words("name") : undefined) ?? id;
  return {
    id,
    name,
    ...readNameReading(record, path, report),
    description: words("description") ?? id,
  };
}

function checkPassages(
  spaces: VisitorPolicy["spaces"],
  path: string,
  report: PolicyConflicts["report"],
) {
  const routes = new Map(
    spaces.map((room) => [room.id, new Map(room.exits.map((exit) => [exit.name, exit]))]),
  );
  const broken = new Set(spaces.filter(isFaulty).map(({ id }) => id));
  const pairs = new Map<VisitorExit, VisitorExit>();
  const open = new Set(spaces.flatMap((room) => (room.denyEntry === undefined ? [room.id] : [])));
  forEachEntry(spaces, (space, i) => {
    forEachEntry(space.exits, (exit, j) =>
      checkGroup(report, () => {
        const at = `${path}.spaces[${i}].exits[${j}]`;
        const destination = routes.get(exit.to);
        if (!destination)
          fail("INVALID_POLICY", `${at}.to`, "exit must lead to a listed visitor space");
        if (isFaulty(space) || broken.has(exit.to)) return;
        // A way that takes two leaves nobody stranded: one person alone can always come back, and
        // the one left behind can always leave, into a place that lets them in.
        const alone = (way: VisitorExit) => !way.way?.high && !way.way?.steady;
        const out = (way: VisitorExit) => alone(way) && open.has(way.to);
        if (
          !alone(exit) &&
          (!space.exits.some(out) ||
            ![...destination.values()].some((back) => back.to === space.id && alone(back)))
        )
          fail(
            "INVALID_POLICY",
            `${at}.way`,
            "a high or steady way needs a way out and a way back that one person can take alone",
          );
        if (exit.reverse === undefined) return;
        const back = destination.get(exit.reverse);
        if (
          !back ||
          back.to !== space.id ||
          (back.reverse !== undefined && back.reverse !== exit.name) ||
          (pairs.has(back) && pairs.get(back) !== exit)
        )
          fail("INVALID_POLICY", `${at}.reverse`, "expected an unambiguous return exit");
        pairs.set(exit, back);
        pairs.set(back, exit);
      }),
    );
  });
}

const NAMED = ["id", "name", "description"];

function readExit(
  value: unknown,
  path: string,
  names: Set<string>,
  spellings: VisitorNames,
  report: Report,
): VisitorExit {
  const raw = exact(
    value,
    ["name", "to"],
    ["reverse", "way", ...EXIT_FIELDS.keys],
    path,
    "INVALID_POLICY",
    report,
  );
  const spelled = spellings.add(raw.name, path + ".name", report);
  const exit: Partial<VisitorExit> = {};
  const add = (read: () => Partial<VisitorExit>) =>
    checkGroup(report, () => Object.assign(exit, read()));
  if (Object.hasOwn(raw, "way")) add(() => ({ way: way(raw.way, `${path}.way`) }));
  EXIT_FIELDS.read(raw, path, exit, undefined, report);
  if (Object.hasOwn(raw, "reverse"))
    add(() => ({ reverse: text(raw.reverse, `${path}.reverse`, "INVALID_POLICY") }));
  if (spelled) add(() => ({ name: unique(raw.name, `${path}.name`, names) }));
  return {
    ...exit,
    name: spelled ? text(raw.name, `${path}.name`, "INVALID_POLICY") : String(raw.name).trim(),
    to: text(raw.to, `${path}.to`, "INVALID_POLICY"),
  };
}

function readSpace(
  value: unknown,
  path: string,
  ids: Set<string>,
  visitorNames: VisitorNames,
  report: PolicyConflicts["report"],
): VisitorSpace {
  const raw = exact(
    value,
    [...NAMED, "exits"],
    ["denyEntry", "proper", "article", ...SPACE_FIELDS.keys],
    path,
    "INVALID_POLICY",
    report,
  );
  const spelled = visitorNames.add(raw.name, path + ".name", report);
  const spellings = new VisitorNames();
  const names = new Set<string>();
  const exits = readEntries(
    report,
    checkGroup(report, () => list(raw.exits, `${path}.exits`)) ?? [],
    (item, i, note) => readExit(item, `${path}.exits[${i}]`, names, spellings, note),
  );
  const denyEntry = Object.hasOwn(raw, "denyEntry")
    ? checkGroup(report, () => text(raw.denyEntry, `${path}.denyEntry`, "INVALID_POLICY"))
    : undefined;
  const space: VisitorSpace = {
    ...description(raw, path, ids, report, spelled),
    ...(denyEntry !== undefined && { denyEntry }),
    exits,
  };
  SPACE_FIELDS.read(raw, path, space, { space }, report);
  return space;
}

function readEntity(
  value: unknown,
  path: string,
  ids: Set<string>,
  names: VisitorNames,
  report: Report,
): VisitorEntity {
  const raw = exact(
    value,
    NAMED,
    ["proper", "article", ...ENTITY_FIELDS.keys],
    path,
    "INVALID_POLICY",
    report,
  );
  const spelled = names.add(raw.name, path + ".name", report);
  names.add(raw.group, path + ".group", report);
  const entity: Partial<VisitorEntity> = {};
  const reading = { report, id: String(raw.id), entity };
  ENTITY_FIELDS.read(raw, path, entity, reading, report, true);
  const named = Object.assign(entity, description(raw, path, ids, report, spelled));
  ENTITY_FIELDS.read(raw, path, entity, reading, report);
  return named;
}

/** Parse installed policy bytes after decodeResource. Pack validation checks manifest references. */
export function parseVisitorPolicy(value: unknown, path = "visitorPolicy"): VisitorPolicy {
  const conflicts = new PolicyConflicts();
  try {
    const policy = readVisitorPolicy(value, path, new VisitorNames(), conflicts);
    checkGroup(conflicts.report, () => checkLivingRoles(policy, path, conflicts.report));
    conflicts.refuseIfAny();
    return policy;
  } catch (error) {
    return conflicts.rethrow(error);
  }
}

export function readVisitorPolicy(
  value: unknown,
  path: string,
  names: VisitorNames,
  conflicts: PolicyConflicts,
): VisitorPolicy {
  const raw = exact(
    value,
    ["type", "schemaVersion", "entrySpaceId", "spaces", "entities"],
    POLICY_KEYS,
    path,
    "INVALID_POLICY",
    (code, field, message) => {
      if (field === `${path}.game`)
        conflicts.report(
          "INVALID_POLICY",
          field,
          "Replace game with games[].endings for wins and games[].score.points for points.",
        );
      else conflicts.report(code, field, message);
    },
  );
  if (raw.type !== VISITOR_POLICY_TYPE)
    fail("INVALID_POLICY", `${path}.type`, "expected visitor policy");
  if (raw.schemaVersion !== 1)
    fail("INVALID_POLICY", `${path}.schemaVersion`, "expected visitor policy schema version 1");
  const { report } = conflicts;
  const entrySpaceId =
    checkGroup(report, () => text(raw.entrySpaceId, `${path}.entrySpaceId`, "INVALID_POLICY")) ??
    "";
  const spaceIds = new Set<string>();
  const entityIds = new Set<string>();
  // Its spaces and things follow, and no field that reads them comes before.
  const policy = { type: VISITOR_POLICY_TYPE, schemaVersion: 1, entrySpaceId } as {
    -readonly [Key in CorePolicyField]: VisitorPolicy[Key];
  };
  const reading = { path, policy, spaceIds, entityIds, report };
  readPolicyFields(raw, reading, true);
  // An entry with a fault keeps its ID for dependent declarations. One without an ID is left out,
  // and its siblings keep their original indices for the remaining checks.
  const spaces = readEntries(report, list(raw.spaces, `${path}.spaces`), (item, i, note) =>
    readSpace(item, `${path}.spaces[${i}]`, spaceIds, names, note),
  );
  // The entry may be a space whose ID could not be read.
  const allRead = Array.isArray(raw.spaces) && spaces.length === raw.spaces.length;
  if (
    entrySpaceId &&
    allRead &&
    !spaces.some((space) => space.id === entrySpaceId && space.denyEntry === undefined)
  )
    report("INVALID_POLICY", `${path}.entrySpaceId`, "entry must name an open visitor space");
  checkPassages(spaces, path, report);
  policy.spaces = spaces;
  policy.entities = readEntries(report, list(raw.entities, `${path}.entities`), (item, i, note) =>
    readEntity(item, `${path}.entities[${i}]`, entityIds, names, note),
  );
  reading.spaceIds = new Set(spaces.map(({ id }) => id));
  reading.entityIds = new Set(policy.entities.map(({ id }) => id));
  readPolicyFields(raw, reading, false);
  const placed = new Set<string>();
  forEachEntry(spaces, (space, i) =>
    forEachEntry(space.exits, (exit, j) => {
      const at = `${path}.spaces[${i}].exits[${j}].way`;
      if (exit.way?.gapMm && !(policy as VisitorPolicy).carrying)
        report("INVALID_POLICY", at + ".gapMm", "a gap needs carrying");
      exit.way?.covers?.forEach((id, k) => {
        if (!reading.entityIds.has(id) || placed.has(id))
          report("INVALID_POLICY", at + ".covers[" + k + "]", "expected a distinct covering thing");
        placed.add(id);
      });
    }),
  );
  const needed = deliveryThings(policy as VisitorPolicy);
  if (needed.size) {
    const dark = spaces.some((space) => space.dark || space.darkWhen);
    // Preserve the source indices associated with the parsed entities.
    for (const item of policy.entities)
      if (item.protected === undefined && (needed.has(item.id) || (dark && item.light)))
        Object.assign(item, { protected: true });
  }
  return deepFreeze<VisitorPolicy>(policy);
}

/** Compile before play so a player cannot lose the prize before starting the game. */
function deliveryThings(policy: VisitorPolicy) {
  const needed = new Set<string>();
  for (const game of policy.games ?? []) {
    type Condition = (typeof game.endings)[number]["when"];
    const points = game.score?.points ?? [];
    const visited = new Set<Condition>();
    function requiresPlace(condition: Condition): boolean {
      if (condition.is === "player-in") return true;
      if (condition.is === "all") return condition.of.some(requiresPlace);
      if (condition.is === "any") return condition.of.every(requiresPlace);
      return false;
    }
    function collect(condition: Condition, atPlace = false) {
      switch (condition.is) {
        case "all":
        case "any": {
          const placed = atPlace || (condition.is === "all" && requiresPlace(condition));
          for (const child of condition.of) collect(child, placed);
          break;
        }
        case "earned":
        case "score":
          for (const { id, when } of points) {
            if ((condition.is === "score" || condition.point === id) && !visited.has(when)) {
              visited.add(when);
              collect(when);
            }
          }
          break;
        case "thing-in":
        case "thing-inside":
          needed.add(condition.thing);
          break;
        case "dropped":
          if (condition.space || atPlace) needed.add(condition.thing);
          break;
        case "player-holds":
          if (atPlace) needed.add(condition.thing);
      }
    }
    for (const ending of game.endings) if (ending.result === "win") collect(ending.when);
  }
  return needed;
}
