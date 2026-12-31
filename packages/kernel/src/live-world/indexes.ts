import {
  componentInstances,
  derivedComponentHost,
  type MovementRecord,
  ObserverIndex,
  pendingPortalSteps,
  type WorldEntity,
} from "@clockgrove/domain";
import { isSought } from "../systems/utility/sought.js";
import { ResidentIndex } from "./residents.js";

/** What a place index finds things by, and the table and field it reads. */
const PLACE_INDEXES = Object.freeze({
  /** Things in someone's hands, by the persona or character holding them. */
  hands: {
    table: "thing",
    field: (item) => record(item.heldBy)?.personaId ?? record(item.heldBy)?.objectId,
  },
  /** Everything in someone's hands, under the one value `"held"`. */
  held: { table: "thing", field: (item) => (item.heldBy === undefined ? undefined : "held") },
  /** Temporary custody is needed on the asker's departure and while time passes. */
  heldFor: {
    table: "thing",
    field: (item) =>
      typeof item.heldFor === "string" ? ["timed", "for:" + item.heldFor] : undefined,
  },
  /** What burns, under the one value `"burning"`. */
  burning: { table: "thing", field: (item) => (item.burning === true ? "burning" : undefined) },
  /** The materials alight, under the one value `"alight"`. */
  alight: {
    table: "reading",
    field: (item) => (item.heat === "burning" ? "alight" : undefined),
  },
  /** Visitors by the persona they use. */
  persona: { table: "visitor", field: (item) => item.personaId },
  /** Visitors by the room they stand in; one who left the world stands in none. */
  room: { table: "visitor", field: (item) => item.spaceId ?? undefined },
  /** Visitors by the player they are. */
  player: { table: "visitor", field: (item) => item.principalId },
  instructed: {
    table: "visitor",
    field: (item) => (record(item.standing)?.instruction ? "active" : undefined),
  },
  /** Every visitor, under the one value `"visitor"`. */
  visitor: { table: "visitor", field: () => "visitor" },
  /** Things by the space they are in. */
  space: { table: "thing", field: (item) => item.spaceId },
  /** Things by the shelter they stand in. */
  location: { table: "thing", field: (item) => item.locationId },
  /** Things by the container holding them. */
  container: { table: "thing", field: (item) => record(item.containment)?.containerId },
  /**
   * Every actor (a thing with needs), under the one value `"actor"`: the decision queue and the
   * wellbeing and lifecycle checks read all of them, so each place holds them. Their number has a
   * cap of its own.
   */
  actor: { table: "thing", field: (item) => (item.actor === undefined ? undefined : "actor") },
  /**
   * Every portal, under the one value `"portal"`: which side of a guarded anchor graph a point is
   * on depends on every portal in the partition, so each place holds them.
   */
  portal: { table: "thing", field: (item) => (item.portal === undefined ? undefined : "portal") },
  /** Things by each portal their active movement has still to cross. */
  crossing: {
    table: "thing",
    field: ({ movement }) =>
      movement === undefined
        ? undefined
        : pendingPortalSteps(movement as MovementRecord).map(({ portalId }) => portalId),
  },
  /** Shelters that declare a cover, by the space they stand in: a walk there passes under them. */
  cover: {
    table: "thing",
    field: (item) => (record(item.shelter)?.coverRadius === undefined ? undefined : item.spaceId),
  },
  /**
   * The things time alone changes, each kind under the one value `"timed"`: plants grow, food spoils
   * and water gathers and dries. A look for due work reads these.
   */
  plant: { table: "plant", field: () => "timed" },
  perishable: { table: "perishable", field: () => "timed" },
  water: { table: "water", field: () => "timed" },
  /**
   * The dead moved out of the world's things, under the one value `"dead"`: no thing leads to them,
   * and the living name them as parents, so each place holds them. Their number has a cap of its own.
   */
  dead: { table: "lineage", field: () => "dead" },
  /**
   * The things a change to the world's regions is checked against, under the one value `"region"`:
   * a walk's crossings, a dwell's entry and a portal's ends all name regions.
   */
  region: {
    table: "thing",
    field: (item) =>
      item.movement === undefined && item.settledDwells === undefined && item.portal === undefined
        ? undefined
        : "region",
  },
  /** Things an act made, under the one value `"made"`: a world bounds how many it holds. */
  made: { table: "thing", field: (item) => (item.made === true ? "made" : undefined) },
  /** Those who left a group, by name: the next to leave is given a name nobody has. */
  individual: { table: "thing", field: (item) => record(item.individual)?.name },
  /** The food, water and shelters of the world, under the one value `"sought"`. */
  sought: {
    table: "thing",
    field: (item) => (isSought(item as Partial<WorldEntity>) ? "sought" : undefined),
  },
  /** Things by each component id an author gave them; any other is derived from the thing's id. */
  component: {
    table: "thing",
    field: (item) => Object.values(record(item.authoredComponentIds) ?? {}),
  },
  /**
   * Things, bindings, carried records and visitors by every name in them but a thing's own id: the
   * dead leave the world's things only when nothing names them.
   */
  mention: { table: "thing", field: ({ objectId: _own, ...item }) => namesIn(item) },
  binding: { table: "asset-binding", field: (item) => namesIn(item) },
  carried: { table: "surface-carried", field: (item) => namesIn(item) },
  known: { table: "visitor", field: (item) => namesIn(item) },
  /** Asset bindings by the thing they bind. */
  subject: { table: "asset-binding", field: (item) => item.subjectId },
  /** Carried surface records by the thing carrying them. */
  holder: { table: "surface-carried", field: (item) => item.objectId },
  /**
   * Carried surface records whose row key may sort apart from the record, under the one value
   * `"unsorted"`: while one is held, a new record may need the whole collection ranked.
   */
  unsorted: {
    table: "surface-carried",
    field: (item) => (sortsAsItsKey(item) ? undefined : "unsorted"),
  },
} satisfies Record<string, PlaceIndex>);

/**
 * Records are kept in order of holder, then channel, and rows in order of their JSON key. The two
 * agree for names whose characters all sort after the closing quote and are written as they are.
 */
const plainInJson = (name: unknown): boolean =>
  typeof name === "string" && JSON.stringify(name) === `"${name}"` && !/[ !]/u.test(name);

/** Whether a carried record's row key sorts among other such keys as the record does. */
export function sortsAsItsKey(item: Readonly<Record<string, unknown>>): boolean {
  return plainInJson(item.objectId) && plainInJson(item.channel);
}

function namesIn(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (value !== null && typeof value === "object")
    for (const item of Object.values(value)) namesIn(item, into);
  return into;
}

export { derivedComponentHost };

/** The component ids a thing row holds. */
export const componentIdsOf = (item: unknown): readonly string[] =>
  item === undefined ? [] : componentInstances(item as WorldEntity).map(({ id }) => id);

export type PlaceIndexName = keyof typeof PLACE_INDEXES;

interface PlaceIndex {
  readonly table: string;
  /** The value a row is found by, or each of several. */
  readonly field: (item: Readonly<Record<string, unknown>>) => unknown;
}

/** Index work counted where it happens: each lookup, and each entry moved by a placed row. */
export interface IndexSteps {
  readonly lookups: number;
  readonly updates: number;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

const NAMES = Object.keys(PLACE_INDEXES) as PlaceIndexName[];

/**
 * The live rows' place indexes: which rows name a space, a shelter, a container or a holder. They
 * are kept as rows are placed (built, written or put back by a rollback), so they always agree
 * with the rows; an act finds the things of a place without walking the others.
 */
export class PlaceIndexes {
  readonly residents = new ResidentIndex();
  readonly observers = new ObserverIndex();
  readonly #entries = new Map<PlaceIndexName, Map<string, Set<string>>>(
    NAMES.map((name) => [name, new Map()]),
  );
  /** The keys of everything sought in ascending order, kept so as each one joins or leaves. */
  readonly #sought: string[] = [];
  #hasTemporaryHolds = false;
  #lookups = 0;
  #updates = 0;

  /** The row observer that keeps the indexes; give it to the row store. */
  readonly observe = (table: string, key: string, before: unknown, after: unknown): void => {
    this.residents.observe(table, key, before, after);
    if (table === "thing")
      this.observers.update(before as WorldEntity | undefined, after as WorldEntity | undefined);
    for (const name of NAMES) {
      const index = PLACE_INDEXES[name];
      if (index.table !== table) continue;
      const old = indexedValues(index, before);
      const now = indexedValues(index, after);
      const entries = this.#entries.get(name)!;
      for (const value of old) {
        if (now.has(value)) continue;
        this.#updates += 1;
        const keys = entries.get(value);
        if (name === "sought") this.#sought.splice(placeIn(this.#sought, key), 1);
        keys?.delete(key);
        if (keys?.size === 0) entries.delete(value);
      }
      for (const value of now) {
        if (old.has(value)) continue;
        this.#updates += 1;
        let keys = entries.get(value);
        if (name === "sought") this.#sought.splice(placeIn(this.#sought, key), 0, key);
        if (keys === undefined) entries.set(value, (keys = new Set()));
        keys.add(key);
      }
      if (name === "heldFor") this.#hasTemporaryHolds = entries.size > 0;
    }
  };

  get hasTemporaryHolds(): boolean {
    return this.#hasTemporaryHolds;
  }

  /** The keys of the rows whose indexed field is `value`, in no particular order. */
  keys(name: PlaceIndexName, value: string): string[] {
    this.#lookups += 1;
    return [...(this.#entries.get(name)!.get(value) ?? [])];
  }

  /** The keys of everything sought, in ascending order. */
  sought(): readonly string[] {
    this.#lookups += 1;
    return this.#sought;
  }

  /** Whether `key` is among the keys of everything sought. */
  isSought(key: string): boolean {
    return this.#entries.get("sought")!.get("sought")?.has(key) === true;
  }

  /** How many different values the indexed field has. */
  values(name: PlaceIndexName): number {
    this.#lookups += 1;
    return this.#entries.get(name)!.size;
  }

  /** Whether any row's indexed field is `value`. */
  has(name: PlaceIndexName, value: string): boolean {
    this.#lookups += 1;
    return this.#entries.get(name)!.has(value);
  }

  /** How many rows' indexed field is `value`. */
  count(name: PlaceIndexName, value: string): number {
    this.#lookups += 1;
    return this.#entries.get(name)!.get(value)?.size ?? 0;
  }

  /** Whether a row whose indexed field is `value` passes `test`; stops at the first that does. */
  some(name: PlaceIndexName, value: string, test: (key: string) => boolean): boolean {
    this.#lookups += 1;
    for (const key of this.#entries.get(name)!.get(value) ?? []) if (test(key)) return true;
    return false;
  }

  steps(): IndexSteps {
    return Object.freeze({ lookups: this.#lookups, updates: this.#updates });
  }
}

/** Where `key` stands in ascending `keys`, or where it would. */
function placeIn(keys: readonly string[], key: string): number {
  let low = 0;
  for (let high = keys.length; low < high; ) {
    const middle = (low + high) >> 1;
    if (keys[middle]! < key) low = middle + 1;
    else high = middle;
  }
  return low;
}

const NO_VALUES: ReadonlySet<string> = new Set();

function indexedValues(index: PlaceIndex, item: unknown): ReadonlySet<string> {
  const fields = record(item);
  if (fields === undefined) return NO_VALUES;
  const value = index.field(fields);
  const values = (Array.isArray(value) ? value : [value]).filter(
    (one): one is string => typeof one === "string" && one.length > 0,
  );
  return values.length === 0 ? NO_VALUES : new Set(values);
}
