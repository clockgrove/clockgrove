import type { WorldState } from "@clockgrove/domain";
import {
  canonicalSerialize,
  type HolderLookup,
  LiveWorld,
  type MobilityState,
  type RowChange,
  WORLD_HEADER_KEY,
  WORLD_HEADER_TABLE,
  type WorldHold,
} from "@clockgrove/kernel";
import type { Elements, ThingElements } from "./elements.js";

type Holder = MobilityState["possessions"][number]["holder"];

/** The table of a game's possessions: one row per held thing, keyed by its id, holding who has it. */
export const POSSESSION_TABLE = "possession";

/**
 * The table of what the elements made of a game's things: one row per tracked thing, keyed by its id
 * (how wet and hot it is, what it holds), beside the kernel's own row of that thing.
 */
export const ELEMENT_TABLE = "element";

/** The table and key of the one row for the rest of the elements: what was spilled, and where. */
export const SPREAD_TABLE = "elements";
export const SPREAD_KEY = "spread";

/** A turn as a game's rows hold it: its world, who has what, and what the elements made of things. */
export type GameMoment = MobilityState & { readonly elements?: Elements | undefined };

export type GameRow = readonly [table: string, key: string, value: unknown];

/** A game's world as its host stores it: a header row, one row per thing, one per possession. */
export interface GameRows {
  /** Every row. */
  all(): Iterable<GameRow>;
  /** The rows that differ from where the session was started or resumed. */
  changes(): readonly RowChange[];
}

const sameValue = (left: unknown, right: unknown) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    canonicalSerialize(left) === canonicalSerialize(right));

/** Rows kept by key: each entry's value now, and what those changed since the baseline had then. */
class KeptRows<T> {
  readonly #table: string;
  readonly now = new Map<string, T>();
  readonly #before = new Map<string, T | undefined>();

  constructor(table: string) {
    this.#table = table;
  }

  /** Moves the rows to `entries`, touching only those that differ. */
  move(entries: Iterable<readonly [key: string, value: T]>): void {
    const left = new Set(this.now.keys());
    for (const [key, value] of entries) {
      left.delete(key);
      this.#put(key, value);
    }
    for (const key of left) this.#put(key, undefined);
  }

  /** From now on, `changes` counts from where the rows stand. */
  rebase(): void {
    this.#before.clear();
  }

  #put(key: string, value: T | undefined): void {
    const before = this.now.get(key);
    if (sameValue(before, value)) {
      // The turns that follow share this very value, so none of them compares it again.
      if (value !== undefined) this.now.set(key, value);
      return;
    }
    if (!this.#before.has(key)) this.#before.set(key, before);
    if (value === undefined) this.now.delete(key);
    else this.now.set(key, value);
  }

  *all(): Generator<GameRow> {
    for (const [key, value] of this.now) yield [this.#table, key, value];
  }

  changes(): RowChange[] {
    return [...this.#before].flatMap(([key, before]) => {
      const after = this.now.get(key);
      return sameValue(before, after) ? [] : [{ table: this.#table, key, before, after }];
    });
  }
}

const owned = new WeakMap<WorldState, WorldState>();
const bases = new WeakMap<WorldState, LiveWorld>();

/**
 * The games' own copy of a definition's state, made once: every game of that definition starts from
 * these very things, so the rows a turn changed are those that differ by reference. The host must
 * not change a definition's state after its first game.
 */
export function ownState(given: WorldState): WorldState {
  let state = owned.get(given);
  if (state === undefined) owned.set(given, (state = structuredClone(given)));
  return state;
}

function baseOf(state: WorldState): LiveWorld {
  let base = bases.get(state);
  if (base === undefined) {
    base = LiveWorld.from(state);
    // `from` holds a validated copy; the turns share the things of `state` itself.
    base.adopt(state);
    bases.set(state, base);
  }
  return base;
}

/**
 * One game's world as its owner keeps it (issue 1964): a live world, the possessions, with the lookup
 * from thing to holder that `lookAsVisitorOnLiveWorld` reads, and what the elements made of things.
 * Moving it to a turn changes only the rows and lookup entries that differ.
 */
export class GameWorld implements GameRows {
  readonly live: LiveWorld;
  readonly #origin: WorldState;
  readonly #holders = new KeptRows<Holder>(POSSESSION_TABLE);
  readonly #elements = new KeptRows<ThingElements>(ELEMENT_TABLE);
  readonly #spread = new KeptRows<Omit<Elements, "things">>(SPREAD_TABLE);
  #possessions: MobilityState["possessions"] | undefined;
  #made: Elements | undefined;
  #hold: WorldHold;

  /** The world of a game that began at `origin`, opened at the turn `at`. */
  constructor(origin: WorldState, at: GameMoment) {
    this.#origin = origin;
    this.live = baseOf(origin).fork();
    this.move(at);
    this.#hold = this.#rebase();
  }

  /**
   * The world of a game that began at `origin`, opened at the turn `at`: `kept`, the rows of an
   * earlier session of the same game, moved there, when its host still has them.
   */
  static open(origin: WorldState, at: GameMoment, kept?: GameRows): GameWorld {
    if (!(kept instanceof GameWorld) || kept.#origin !== origin) return new GameWorld(origin, at);
    kept.move(at);
    kept.#hold.keep();
    kept.#hold = kept.#rebase();
    return kept;
  }

  #rebase(): WorldHold {
    for (const rows of [this.#holders, this.#elements, this.#spread]) rows.rebase();
    return this.live.hold();
  }

  get holders(): HolderLookup {
    return this.#holders.now;
  }

  move({ state, possessions, elements }: GameMoment): this {
    if (!this.live.holds(state)) this.live.adopt(state);
    if (possessions !== this.#possessions) {
      this.#holders.move(possessions.map(({ objectId, holder }) => [objectId, holder]));
      this.#possessions = possessions;
    }
    if (elements !== this.#made) {
      const { things = {}, ...spread } = elements ?? {};
      this.#elements.move(Object.entries(things));
      this.#spread.move(elements ? [[SPREAD_KEY, spread as Omit<Elements, "things">]] : []);
      this.#made = elements;
    }
    return this;
  }

  *all(): Generator<GameRow> {
    yield* this.live.rows();
    for (const rows of [this.#holders, this.#elements, this.#spread]) yield* rows.all();
  }

  changes(): readonly RowChange[] {
    return [
      ...this.#hold.changes(),
      ...[this.#holders, this.#elements, this.#spread].flatMap((rows) => rows.changes()),
    ];
  }
}

/**
 * The rows of a cave or an expedition, which tracks only the things its rules move and the things
 * the elements act on: one row per thing, saying where it is or who has it and what the elements
 * made of it, and the rest of `state` in the header row.
 */
export function trackedRows(
  { elements, ...rest }: { readonly elements?: Elements },
  locations: Iterable<readonly [string, unknown]>,
): GameRow[] {
  const { things = {}, ...spread } = elements ?? {};
  const rows = new Map<string, object>();
  for (const [objectId, location] of locations) rows.set(objectId, { objectId, location });
  for (const [objectId, made] of Object.entries(things))
    rows.set(objectId, { objectId, ...rows.get(objectId), elements: made });
  return [
    [WORLD_HEADER_TABLE, WORLD_HEADER_KEY, elements ? { ...rest, elements: spread } : rest],
    ...Array.from(rows, ([objectId, row]): GameRow => ["thing", objectId, row]),
  ];
}

/** `rows` as they stand, with those that differ from `began`; the things tracked never change. */
export function trackedSince(began: readonly GameRow[], rows: readonly GameRow[]): GameRows {
  return {
    all: () => rows,
    changes: () => {
      const address = (table: string, key: string) => JSON.stringify([table, key]);
      const before = new Map(began.map(([table, key, value]) => [address(table, key), value]));
      return rows.flatMap(([table, key, after]) => {
        const was = before.get(address(table, key));
        return was !== undefined && canonicalSerialize(was) === canonicalSerialize(after)
          ? []
          : [{ table, key, before: was, after }];
      });
    },
  };
}
