import { fail, readEach, readTogether } from "./errors.js";
import {
  factKind,
  factValue,
  PLACE_FACTS,
  type PlainFactName,
  type PlainFactValue,
  THING_FACTS,
} from "./facts.js";
import { array, compareText, exact, identity, isRecord, text } from "./validation/shape.js";
import { type NameReading, readNameReading } from "./visitor-policy.js";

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
export interface ThingPart extends NameReading {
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
  return readTogether<Bounds>((attempt, report) => {
    const record = exact(value, ["min", "max"], [], path, "INVALID_POLICY", report);
    const low = attempt(() => count(record.min, `${path}.min`, min, max));
    const high = attempt(() => count(record.max, `${path}.max`, low ?? min, max));
    return { min: low, max: high };
  });
}

function facts(value: unknown, path: string, kind: "thing" | "place"): GeneratedFacts {
  if (!isRecord(value)) return fail("INVALID_POLICY", path, "expected a record of facts");
  const vocabulary: readonly PlainFactName[] = kind === "thing" ? THING_FACTS : PLACE_FACTS;
  const names = Object.keys(value).sort(compareText);
  return Object.fromEntries(
    readEach(names, (name): [PlainFactName, PlainFactValue] => {
      const fact = vocabulary.find((item) => item === name);
      if (!fact || factKind(fact) !== kind)
        return fail("INVALID_POLICY", `${path}.${name}`, `expected a ${kind} fact`);
      const checked = factValue(fact, value[fact]);
      if (checked === undefined)
        return fail("INVALID_POLICY", `${path}.${name}`, "invalid fact value");
      return [fact, checked];
    }),
  );
}

function partId(value: unknown, path: string, seen: Set<string>): string {
  if (typeof value !== "string" || !PART_ID.test(value))
    return fail("INVALID_POLICY", path, "expected a lowercase part id");
  if (seen.has(value)) fail("DUPLICATE_IDENTITY", path, "part ids are unique");
  seen.add(value);
  return value;
}

function room(value: unknown, path: string, seen: Set<string>): RoomPart {
  return readTogether<RoomPart>((attempt, report) => {
    const needed = ["id", "name", "description", "facts"];
    const record = exact(value, needed, ["at", "denyEntry"], path, "INVALID_POLICY", report);
    const words = (key: string) =>
      attempt(() => text(record[key], `${path}.${key}`, "INVALID_POLICY"));
    const at = POSITIONS.find((position) => position === record.at);
    if (record.at !== undefined && !at)
      report("INVALID_POLICY", `${path}.at`, "expected first, middle or last");
    const denyEntry = record.denyEntry === undefined ? undefined : words("denyEntry");
    return {
      id: attempt(() => partId(record.id, `${path}.id`, seen)),
      name: words("name"),
      description: words("description"),
      facts: attempt(() => facts(record.facts, `${path}.facts`, "place")),
      ...(at && { at }),
      ...(denyEntry !== undefined && { denyEntry }),
    };
  });
}

function item(value: unknown, path: string, seen: Set<string>): ThingPart {
  return readTogether<ThingPart>((attempt, report) => {
    const needed = ["id", "name", "description", "archetype", "facts"];
    const record = exact(value, needed, ["article", "proper"], path, "INVALID_POLICY", report);
    const words = (key: string) =>
      attempt(() => text(record[key], `${path}.${key}`, "INVALID_POLICY"));
    return {
      id: attempt(() => partId(record.id, `${path}.id`, seen)),
      name: words("name"),
      ...readNameReading(record, path, report),
      description: words("description"),
      archetype: attempt(() => identity(record.archetype, `${path}.archetype`)),
      facts: attempt(() => facts(record.facts, `${path}.facts`, "thing")),
    };
  });
}

/**
 * A world generator declaration: parts written in advance, the rules joining them and what the made
 * world must satisfy. Refuses `INVALID_POLICY` (and `DUPLICATE_IDENTITY`, `UNKNOWN_FIELD`,
 * `MISSING_FIELD`) at the faulty field under `loc`.
 */
export function parseWorldGenerator(value: unknown, loc = "generator"): WorldGenerator {
  return readTogether<WorldGenerator>((attempt, report) => {
    const record = exact(
      value,
      ["type", "schemaVersion", "id", "version", "attempts", "places", "attach", "rooms", "joins"],
      ["things", "items", "requires"],
      loc,
      "INVALID_POLICY",
      report,
    );
    const refuse = (field: string, message: string) =>
      report("INVALID_POLICY", `${loc}.${field}`, message);
    const each = <T>(field: string, read: (entry: unknown, path: string) => T) =>
      attempt(() =>
        readEach(array(record[field], `${loc}.${field}`), (entry, index) =>
          read(entry, `${loc}.${field}[${index}]`),
        ),
      );
    if (record.type !== WORLD_GENERATOR_TYPE) refuse("type", `expected ${WORLD_GENERATOR_TYPE}`);
    if (record.schemaVersion !== 1) refuse("schemaVersion", "expected schema version 1");
    const attach = (["previous", "any"] as const).find((one) => one === record.attach);
    if (!attach) refuse("attach", "expected previous or any");
    const seenRooms = new Set<string>();
    const rooms = each("rooms", (entry, path) => room(entry, path, seenRooms));
    const seenThings = new Set<string>();
    const items =
      record.items === undefined
        ? []
        : each("items", (entry, path) => item(entry, path, seenThings));
    const joins = each("joins", (entry, path) =>
      readTogether<GeneratorJoin>((attempt, report) => {
        const join = exact(entry, ["exit", "back"], [], path, "INVALID_POLICY", report);
        return {
          exit: attempt(() => text(join.exit, `${path}.exit`, "INVALID_POLICY")),
          back: attempt(() => text(join.back, `${path}.back`, "INVALID_POLICY")),
        };
      }),
    );
    const places = attempt(() => bounds(record.places, `${loc}.places`, 1, GENERATOR_PLACE_LIMIT));
    const things =
      record.things === undefined
        ? { min: 0, max: 0 }
        : attempt(() => bounds(record.things, `${loc}.things`, 0, GENERATOR_THING_LIMIT));
    const most = places?.max ?? 1;
    for (const position of POSITIONS) {
      const needed = position === "middle" ? most > 2 : position === "first" || most > 1;
      if (needed && rooms && !rooms.some(({ at }) => at === undefined || at === position))
        refuse("rooms", `no room may stand ${position}`);
    }
    if (most > 1 && joins?.length === 0) refuse("joins", "places beyond the first need a join");
    if (things && things.max > 0 && items?.length === 0)
      refuse("items", "things per place need a thing part");
    const readRequires = (): WorldGenerator["requires"] => {
      const at = `${loc}.requires`;
      const { walkthrough } = exact(record.requires, [], ["walkthrough"], at, "INVALID_POLICY");
      if (walkthrough === undefined) return {};
      const range = bounds(walkthrough, `${at}.walkthrough`, 0, Number.MAX_SAFE_INTEGER);
      return { walkthrough: range };
    };
    return {
      type: WORLD_GENERATOR_TYPE,
      schemaVersion: 1 as const,
      id: attempt(() => identity(record.id, `${loc}.id`)),
      version: attempt(() => text(record.version, `${loc}.version`, "INVALID_POLICY")),
      attempts: attempt(() =>
        count(record.attempts, `${loc}.attempts`, 1, GENERATOR_ATTEMPT_LIMIT),
      ),
      places,
      things,
      attach,
      rooms,
      items,
      joins,
      requires: record.requires === undefined ? {} : attempt(readRequires),
    };
  });
}
