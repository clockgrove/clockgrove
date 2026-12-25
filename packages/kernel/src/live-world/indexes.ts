/** What a place index finds things by, and the table and field it reads. */
const PLACE_INDEXES = Object.freeze({
  /** Things in someone's hands, by the persona or character holding them. */
  hands: {
    table: "thing",
    field: (item) => record(item.heldBy)?.personaId ?? record(item.heldBy)?.objectId,
  },
  /** Everything in someone's hands, under the one value `"held"`. */
  held: { table: "thing", field: (item) => (item.heldBy === undefined ? undefined : "held") },
  /** What burns, under the one value `"burning"`. */
  burning: { table: "thing", field: (item) => (item.burning === true ? "burning" : undefined) },
  /** Visitors by the persona they use. */
  persona: { table: "visitor", field: (item) => item.personaId },
  /** Visitors by the room they stand in; one who left the world stands in none. */
  room: { table: "visitor", field: (item) => item.spaceId ?? undefined },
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
  actor: { table: "thing", field: (item) => (item.needs === undefined ? undefined : "actor") },
  /**
   * Every portal, under the one value `"portal"`: which side of a guarded anchor graph a point is
   * on depends on every portal in the partition, so each place holds them.
   */
  portal: { table: "thing", field: (item) => (item.portal === undefined ? undefined : "portal") },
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

export type PlaceIndexName = keyof typeof PLACE_INDEXES;

interface PlaceIndex {
  readonly table: string;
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
  readonly #entries = new Map<PlaceIndexName, Map<string, Set<string>>>(
    NAMES.map((name) => [name, new Map()]),
  );
  #lookups = 0;
  #updates = 0;

  /** The row observer that keeps the indexes; give it to the row store. */
  readonly observe = (table: string, key: string, before: unknown, after: unknown): void => {
    for (const name of NAMES) {
      const index = PLACE_INDEXES[name];
      if (index.table !== table) continue;
      const old = indexedValue(index, before);
      const now = indexedValue(index, after);
      if (old === now) continue;
      const entries = this.#entries.get(name)!;
      if (old !== undefined) {
        this.#updates += 1;
        const keys = entries.get(old);
        keys?.delete(key);
        if (keys?.size === 0) entries.delete(old);
      }
      if (now !== undefined) {
        this.#updates += 1;
        let keys = entries.get(now);
        if (keys === undefined) entries.set(now, (keys = new Set()));
        keys.add(key);
      }
    }
  };

  /** The keys of the rows whose indexed field is `value`, in no particular order. */
  keys(name: PlaceIndexName, value: string): string[] {
    this.#lookups += 1;
    return [...(this.#entries.get(name)!.get(value) ?? [])];
  }

  /** Whether any row's indexed field is `value`. */
  has(name: PlaceIndexName, value: string): boolean {
    this.#lookups += 1;
    return this.#entries.get(name)!.has(value);
  }

  steps(): IndexSteps {
    return Object.freeze({ lookups: this.#lookups, updates: this.#updates });
  }
}

function indexedValue(index: PlaceIndex, item: unknown): string | undefined {
  const fields = record(item);
  if (fields === undefined) return undefined;
  const value = index.field(fields);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
