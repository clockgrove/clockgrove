import type { WorldState } from "@clockgrove/domain";
import {
  canonicalSerialize,
  type HolderLookup,
  LiveWorld,
  type MobilityState,
  type RowChange,
  WORLD_HEADER_KEY,
  WORLD_HEADER_TABLE,
} from "@clockgrove/kernel";
import type { Elements } from "./elements.js";

type Holder = MobilityState["possessions"][number]["holder"];

/** The table of a game's possessions: one row per held thing, keyed by its id, holding who has it. */
export const POSSESSION_TABLE = "possession";

export type GameRow = readonly [table: string, key: string, value: unknown];

/** A game's world as its host stores it: a header row, one row per thing, one per possession. */
export interface GameRows {
  /** Every row. */
  all(): Iterable<GameRow>;
  /** The rows that differ from where the session was started or resumed. */
  changes(): readonly RowChange[];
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

const sameHolder = (left: Holder | undefined, right: Holder | undefined) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    canonicalSerialize(left) === canonicalSerialize(right));

/**
 * One game's world as its owner keeps it (issue 1964): a live world and the possessions, with the
 * lookup from thing to holder that `lookAsVisitorOnLiveWorld` reads. Moving it to a turn changes
 * only the rows and lookup entries that differ.
 */
export class GameWorld implements GameRows {
  readonly live: LiveWorld;
  readonly #holders = new Map<string, Holder>();
  #possessions: MobilityState["possessions"] = [];
  readonly #changedState: () => readonly RowChange[];
  /** The holder each possession changed since the world was opened had then. */
  readonly #before = new Map<string, Holder | undefined>();

  /** The world of a game that began at `origin`, opened at the turn `at`. */
  constructor(origin: WorldState, at: MobilityState) {
    this.live = baseOf(origin).fork();
    this.move(at);
    this.#before.clear();
    this.#changedState = this.live.hold().changes;
  }

  get holders(): HolderLookup {
    return this.#holders;
  }

  move({ state, possessions }: MobilityState): this {
    if (!this.live.holds(state)) this.live.adopt(state);
    if (possessions === this.#possessions) return this;
    const left = new Set(this.#holders.keys());
    for (const { objectId, holder } of possessions) {
      left.delete(objectId);
      this.#hold(objectId, holder);
    }
    for (const objectId of left) this.#hold(objectId, undefined);
    this.#possessions = possessions;
    return this;
  }

  #hold(objectId: string, holder: Holder | undefined): void {
    const before = this.#holders.get(objectId);
    if (sameHolder(before, holder)) return;
    if (!this.#before.has(objectId)) this.#before.set(objectId, before);
    if (holder === undefined) this.#holders.delete(objectId);
    else this.#holders.set(objectId, holder);
  }

  *all(): Generator<GameRow> {
    yield* this.live.rows();
    for (const [objectId, holder] of this.#holders) yield [POSSESSION_TABLE, objectId, holder];
  }

  changes(): readonly RowChange[] {
    const possessions = [...this.#before].flatMap(([key, before]) => {
      const after = this.#holders.get(key);
      return sameHolder(before, after) ? [] : [{ table: POSSESSION_TABLE, key, before, after }];
    });
    return [...this.#changedState(), ...possessions];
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
