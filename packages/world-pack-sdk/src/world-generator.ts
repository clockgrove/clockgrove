import { fail } from "./errors.js";
import {
  factKind,
  factValue,
  PLACE_FACTS,
  type PlainFactName,
  type PlainFactValue,
  THING_FACTS,
} from "./facts.js";
import { array, compareText, exact, identity, isRecord, text } from "./validation/shape.js";

export const WORLD_GENERATOR_TYPE = "clockgrove.world-generator";

/** Decision: each attempt runs a whole winnability search, so 64 bounds one make at 64 searches. */
export const GENERATOR_ATTEMPT_LIMIT = 64;
/** Decision: a made world's search grows with its places; 32 keeps a made tree well inside it. */
export const GENERATOR_PLACE_LIMIT = 32;
/** Decision: a place holds at most 8 made things, each one more fact subject to check. */
export const GENERATOR_THING_LIMIT = 8;

export type GeneratedFacts = Readonly<Partial<Record<PlainFactName, PlainFactValue>>>;

/** A room part: a place the generator may make, with words and facts written in advance. */
export interface RoomPart {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly facts: GeneratedFacts;
  /** Where in the made order the room may stand; omitted, anywhere. */
  readonly at?: "first" | "middle" | "last";
  readonly denyEntry?: string;
}

/** A thing part: an entity the generator may place, an actor of `archetype`. */
export interface ThingPart {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly archetype: string;
  readonly facts: GeneratedFacts;
}

/** A join: the exit from an earlier place to the new one, and the way back. */
export interface GeneratorJoin {
  readonly exit: string;
  readonly back: string;
}

export interface Bounds {
  readonly min: number;
  readonly max: number;
}

export interface WorldGenerator {
  readonly type: typeof WORLD_GENERATOR_TYPE;
  readonly schemaVersion: 1;
  readonly id: string;
  readonly version: string;
  readonly attempts: number;
  readonly places: Bounds;
  readonly things: Bounds;
  /** `previous`: each new place joins the one made before it; `any`: any earlier place. */
  readonly attach: "previous" | "any";
  readonly rooms: readonly RoomPart[];
  readonly items: readonly ThingPart[];
  readonly joins: readonly GeneratorJoin[];
  readonly requires: { readonly walkthrough?: Bounds };
}

const PART_ID = /^[a-z][a-z0-9-]*$/u;
const POSITIONS = ["first", "middle", "last"] as const;

function count(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    return fail("INVALID_POLICY", path, `expected an integer from ${min} to ${max}`);
  return value;
}

function bounds(value: unknown, path: string, min: number, max: number): Bounds {
  const record = exact(value, ["min", "max"], [], path, "INVALID_POLICY");
  const low = count(record.min, `${path}.min`, min, max);
  const high = count(record.max, `${path}.max`, low, max);
  return { min: low, max: high };
}

function facts(value: unknown, path: string, kind: "thing" | "place"): GeneratedFacts {
  if (!isRecord(value)) return fail("INVALID_POLICY", path, "expected a record of facts");
  const vocabulary: readonly PlainFactName[] = kind === "thing" ? THING_FACTS : PLACE_FACTS;
  const result: Partial<Record<PlainFactName, PlainFactValue>> = {};
  for (const name of Object.keys(value).sort(compareText)) {
    const fact = vocabulary.find((item) => item === name);
    if (!fact || factKind(fact) !== kind)
      fail("INVALID_POLICY", `${path}.${name}`, `expected a ${kind} fact`);
    const checked = factValue(fact, value[name]);
    if (checked === undefined) fail("INVALID_POLICY", `${path}.${name}`, "invalid fact value");
    result[fact] = checked;
  }
  return result;
}

function partId(value: unknown, path: string, seen: Set<string>): string {
  if (typeof value !== "string" || !PART_ID.test(value))
    return fail("INVALID_POLICY", path, "expected a lowercase part id");
  if (seen.has(value)) fail("DUPLICATE_IDENTITY", path, "part ids are unique");
  seen.add(value);
  return value;
}

function room(value: unknown, path: string, seen: Set<string>): RoomPart {
  const record = exact(
    value,
    ["id", "name", "description", "facts"],
    ["at", "denyEntry"],
    path,
    "INVALID_POLICY",
  );
  const at = record.at;
  if (at !== undefined && !POSITIONS.some((position) => position === at))
    fail("INVALID_POLICY", `${path}.at`, "expected first, middle or last");
  return {
    id: partId(record.id, `${path}.id`, seen),
    name: text(record.name, `${path}.name`, "INVALID_POLICY"),
    description: text(record.description, `${path}.description`, "INVALID_POLICY"),
    facts: facts(record.facts, `${path}.facts`, "place"),
    ...(at === undefined ? {} : { at: at as "first" | "middle" | "last" }),
    ...(record.denyEntry === undefined
      ? {}
      : { denyEntry: text(record.denyEntry, `${path}.denyEntry`, "INVALID_POLICY") }),
  };
}

function item(value: unknown, path: string, seen: Set<string>): ThingPart {
  const record = exact(
    value,
    ["id", "name", "description", "archetype", "facts"],
    [],
    path,
    "INVALID_POLICY",
  );
  return {
    id: partId(record.id, `${path}.id`, seen),
    name: text(record.name, `${path}.name`, "INVALID_POLICY"),
    description: text(record.description, `${path}.description`, "INVALID_POLICY"),
    archetype: identity(record.archetype, `${path}.archetype`),
    facts: facts(record.facts, `${path}.facts`, "thing"),
  };
}

/**
 * A world generator declaration: parts written in advance, the rules joining them and what the made
 * world must satisfy. Refuses `INVALID_POLICY` (and `DUPLICATE_IDENTITY`, `UNKNOWN_FIELD`,
 * `MISSING_FIELD`) at the faulty field under `loc`.
 */
export function parseWorldGenerator(value: unknown, loc = "generator"): WorldGenerator {
  const record = exact(
    value,
    ["type", "schemaVersion", "id", "version", "attempts", "places", "attach", "rooms", "joins"],
    ["things", "items", "requires"],
    loc,
    "INVALID_POLICY",
  );
  if (record.type !== WORLD_GENERATOR_TYPE)
    fail("INVALID_POLICY", `${loc}.type`, `expected ${WORLD_GENERATOR_TYPE}`);
  if (record.schemaVersion !== 1)
    fail("INVALID_POLICY", `${loc}.schemaVersion`, "expected schema version 1");
  if (record.attach !== "previous" && record.attach !== "any")
    fail("INVALID_POLICY", `${loc}.attach`, "expected previous or any");
  const rooms = new Set<string>();
  const parsedRooms = array(record.rooms, `${loc}.rooms`).map((entry, index) =>
    room(entry, `${loc}.rooms[${index}]`, rooms),
  );
  const things = new Set<string>();
  const items = array(record.items ?? [], `${loc}.items`).map((entry, index) =>
    item(entry, `${loc}.items[${index}]`, things),
  );
  const joins = array(record.joins, `${loc}.joins`).map((entry, index) => {
    const path = `${loc}.joins[${index}]`;
    const join = exact(entry, ["exit", "back"], [], path, "INVALID_POLICY");
    return {
      exit: text(join.exit, `${path}.exit`, "INVALID_POLICY"),
      back: text(join.back, `${path}.back`, "INVALID_POLICY"),
    };
  });
  const places = bounds(record.places, `${loc}.places`, 1, GENERATOR_PLACE_LIMIT);
  const perPlace =
    record.things === undefined
      ? { min: 0, max: 0 }
      : bounds(record.things, `${loc}.things`, 0, GENERATOR_THING_LIMIT);
  const fits = (position: "first" | "middle" | "last") =>
    parsedRooms.some((part) => part.at === undefined || part.at === position);
  for (const position of POSITIONS) {
    const needed = position === "middle" ? places.max > 2 : position === "first" || places.max > 1;
    if (needed && !fits(position))
      fail("INVALID_POLICY", `${loc}.rooms`, `no room may stand ${position}`);
  }
  if (places.max > 1 && joins.length === 0)
    fail("INVALID_POLICY", `${loc}.joins`, "places beyond the first need a join");
  if (perPlace.max > 0 && items.length === 0)
    fail("INVALID_POLICY", `${loc}.items`, "things per place need a thing part");
  let requires: WorldGenerator["requires"] = {};
  if (record.requires !== undefined) {
    const declared = exact(
      record.requires,
      [],
      ["walkthrough"],
      `${loc}.requires`,
      "INVALID_POLICY",
    );
    if (declared.walkthrough !== undefined)
      requires = {
        walkthrough: bounds(
          declared.walkthrough,
          `${loc}.requires.walkthrough`,
          0,
          Number.MAX_SAFE_INTEGER,
        ),
      };
  }
  return {
    type: WORLD_GENERATOR_TYPE,
    schemaVersion: 1,
    id: identity(record.id, `${loc}.id`),
    version: text(record.version, `${loc}.version`, "INVALID_POLICY"),
    attempts: count(record.attempts, `${loc}.attempts`, 1, GENERATOR_ATTEMPT_LIMIT),
    places,
    things: perPlace,
    attach: record.attach,
    rooms: parsedRooms,
    items,
    joins,
    requires,
  };
}
