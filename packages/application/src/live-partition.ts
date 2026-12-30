import {
  createWorldState,
  type WorldBehaviorPack,
  type WorldState,
  withPrivateHoldings,
} from "@clockgrove/domain";
import {
  type LivePlace,
  LiveWorld,
  type LiveWorldSteps,
  NotOnAPlace,
  openLiveWorld,
  type PlaceSeeds,
  type RowChange,
  StagingFailed,
  settledContinuation,
  visitorsOf,
  WORLD_HEADER_TABLE,
  type WorldContinuation,
  type WorldHold,
  type WorldVersion,
  type WorldVisitors,
} from "@clockgrove/kernel";
import { type CanonicalNode, encodeCanonicalNode } from "./canonical-node.js";
import {
  type EncodedPartitionState,
  type EncodedStateRow,
  encodePartitionRows,
  encodePartitionState,
  encodeStateDocument,
  type PartitionStateDocument,
  type StateRowChanges,
} from "./partition-state.js";

/** A live partition's state after an act, and the only rows the act changed. */
export interface LivePartitionCommit {
  /** Its `rows` are put together and encoded only if someone reads them. */
  readonly state: EncodedPartitionState;
  readonly rowChanges: StateRowChanges;
}

type Beside = Omit<PartitionStateDocument, "state">;

/** A changed row, encoded when first read: a batch stores only the last of a row's changes. */
function putRow(table: string, key: string, row: unknown): EncodedStateRow {
  let value: CanonicalNode | undefined;
  return {
    table,
    key,
    get value() {
      value ??= encodeCanonicalNode(row);
      return value;
    },
  };
}

/**
 * One partition its owner keeps in memory between acts, with its world live (issue 1964): the kernel
 * runs each act on the world's own rows, so no act decodes the state, puts it together or encodes it
 * whole. The owner's journal steps an act (`begin` … `encode`) and then settles it: kept once the act
 * is queued for its write, put back when it is refused, throws or runs another way.
 */
export class LivePartition {
  #document: PartitionStateDocument;
  #world: LiveWorld | undefined;
  #hold: WorldHold | undefined;
  /** The world as the open act found it. */
  #found: WorldVersion | undefined;
  #next: Beside | undefined;
  /** The document an act left of a world that is not live. */
  #amended: PartitionStateDocument | undefined;
  /** The place the open act was given, until its rows are written or put back. */
  #place: LivePlace<WorldState> | undefined;

  /** Tables whose rows an older layout keeps in the stored header, until an act stores them. */
  #unstored: ReadonlySet<string>;

  /** `document` is a partition as decoded and verified; its world goes live with its first act. */
  constructor(document: PartitionStateDocument) {
    this.#document = document;
    this.#unstored = new Set(document.unstored);
  }

  /** The live world's rows an older layout keeps in the stored header, to store with the new one. */
  #moved(world: LiveWorld): readonly EncodedStateRow[] {
    return this.#unstored.size === 0
      ? []
      : [...world.rows()].flatMap(([table, key, row]) =>
          this.#unstored.has(table) ? [putRow(table, key, row)] : [],
        );
  }

  /** The same rows of a world that is not live. */
  #movedOf(state: WorldState): readonly EncodedStateRow[] {
    return this.#unstored.size === 0
      ? []
      : encodePartitionRows(state).rows.filter(({ table }) => this.#unstored.has(table));
  }

  /** The partition as it stands; it stays that when the partition moves on. Its `state` is put
   * together the first time it is read. */
  get document(): PartitionStateDocument {
    const world = this.#world;
    if (world === undefined) return this.#document;
    const version = world.version();
    const { schedules, randomState } = this.#document;
    return Object.freeze({
      get state() {
        return version.state();
      },
      schedules,
      randomState,
    });
  }

  /** The world as the open act found it, whose things are read one by one; `undefined` between acts. */
  get found(): WorldVersion | undefined {
    return this.#found;
  }

  /** The visitors as they stand, what they hold and what burns. */
  get visitors(): WorldVisitors {
    return this.#world?.visitors ?? visitorsOf(this.#document.state);
  }

  /** The state's own fields (its revision, time and ids), without its things unless they are at hand. */
  get head(): WorldState {
    return this.#world?.current ?? (this.#amended ?? this.#document).state;
  }

  /**
   * The live world for one act. The first act after the partition was read opens it, which runs every
   * state check over the whole state (`openLiveWorld`) and throws `WholeWorldRefused` if one fails.
   */
  begin(pack: WorldBehaviorPack): LiveWorld {
    this.settle(false);
    this.#world ??= openLiveWorld(this.#document.state, pack, this.#document.schedules);
    this.#found = this.#world.version();
    this.#hold = this.#world.hold();
    return this.#world;
  }

  /**
   * The place an act decided outside the kernel reads (a visitor's), as a state of its own: its cost is
   * the place's size, not the world's. What the act makes of it goes to `move`.
   */
  place(seeds: PlaceSeeds): WorldState {
    if (this.#world === undefined) throw new TypeError("the partition's world is not live");
    this.#release();
    this.#place = this.#world.place(seeds);
    return this.#place.state;
  }

  /**
   * The place of `seeds` as it stands between acts, for a read such as a visitor's look; `undefined`
   * while the world is not live. Nothing stays open.
   */
  glance(seeds: PlaceSeeds): WorldState | undefined {
    const place = this.#world?.place(seeds);
    place?.release();
    return place?.state;
  }

  #release(): void {
    this.#place?.release();
    this.#place = undefined;
  }

  /** What its acts have read, written and put together since its world went live. */
  steps(): LiveWorldSteps | undefined {
    return this.#world?.steps();
  }

  /** The rows changed since `begin`. */
  changes(): readonly RowChange[] {
    return this.#hold?.changes() ?? [];
  }

  /**
   * The partition as stored after the act: with `unmoved`, its world as the act found it. Encodes the
   * changed rows, and the header when its document is first read.
   */
  encode(beside: Beside, unmoved = false): LivePartitionCommit {
    const world = this.#world;
    if (world === undefined) throw new TypeError("the partition's world is not live");
    if (unmoved && this.#hold !== undefined) {
      this.#hold.undo();
      this.#hold = world.hold();
    }
    this.#next = beside;
    const changed = this.changes().filter(({ table }) => table !== WORLD_HEADER_TABLE);
    const version = world.version();
    const { revision, simulationTime } = world.current;
    const stored = encodeStateDocument(world.physicalHeader, beside);
    let rows: EncodedPartitionState["rows"] | undefined;
    return {
      state: {
        revision,
        simulationTime,
        documentVersion: stored.documentVersion,
        get document() {
          return stored.document;
        },
        get documentHash() {
          return stored.documentHash;
        },
        stateHash: world.stateHash,
        get rows() {
          rows ??= encodePartitionRows(version.state()).rows;
          return rows;
        },
        schedules: stored.schedules,
      },
      rowChanges: {
        put: [
          ...changed.flatMap(({ table, key, after }) =>
            after === undefined || this.#unstored.has(table) ? [] : [putRow(table, key, after)],
          ),
          ...this.#moved(world),
        ],
        removed: changed.flatMap(({ table, key, after }) =>
          after === undefined ? [{ table, key }] : [],
        ),
      },
    };
  }

  /**
   * The partition as stored after an act decided outside the kernel (a visitor's), which made `next` of
   * its `place`, or of its whole state when it was given none: moves the world there by the rows that
   * differ. `undefined` while its world is not live.
   */
  move(
    next: WorldState,
    schedules = this.#document.schedules,
    randomState = this.#document.randomState,
  ): LivePartitionCommit | undefined {
    if (this.#world === undefined) return undefined;
    const place = this.#place;
    this.#place = undefined;
    if (place === undefined) this.#world.adopt(next);
    else place.stage(next).commit();
    return this.encode({ schedules, randomState });
  }

  /** Room membership for sounds reaching beyond the selected place during an act. */
  occupants(room: string): readonly string[] {
    if (!this.#world) throw new TypeError("the partition's world is not live");
    return this.#world.occupants(room);
  }

  /** The thing with this id as the world stands, read alone where the world is live. */
  thing(objectId: string): WorldState["entities"][number] | undefined {
    return this.#world === undefined
      ? this.#document.state.entities.find((entity) => entity.objectId === objectId)
      : this.#world.thing(objectId);
  }

  /** Bind to the staged rows and queue, before settle publishes the new schedules. */
  bindContinuation(continuation: WorldContinuation): WorldContinuation {
    if (!this.#world || !this.#next) throw new TypeError("no live advance to resume");
    return settledContinuation(continuation, this.#world, this.#next.schedules);
  }

  /** The named random streams as the open act has left them so far. */
  get randomState(): string {
    return (this.#amended ?? this.#next ?? this.#document).randomState;
  }

  /**
   * The partition as stored after `encode` or `unchanged`, with what the act did to the world's own
   * `fields` and drew from its random streams. A world that is not live stays so. An act may amend it
   * more than once.
   */
  amend(
    fields: Parameters<LiveWorld["amend"]>[0],
    randomState = this.randomState,
  ): LivePartitionCommit {
    const world = this.#world;
    if (world === undefined) {
      const { state, schedules } = this.#amended ?? this.#document;
      const { privateHoldings = "privateHoldings" in fields ? undefined : state.privateHoldings } =
        fields;
      const amended: PartitionStateDocument = {
        state: withPrivateHoldings({ ...state, ...fields } as WorldState, privateHoldings),
        schedules,
        randomState,
      };
      this.#amended = amended;
      return {
        state: encodePartitionState(amended),
        rowChanges: { put: this.#movedOf(amended.state), removed: [] },
      };
    }
    if (this.#next === undefined) throw new TypeError("no act on a live world to amend");
    // A control changes nothing of its own, so nothing holds the world yet.
    if (this.#hold === undefined) {
      this.#found = world.version();
      this.#hold = world.hold();
    }
    world.amend(fields);
    return this.encode({ schedules: this.#next.schedules, randomState });
  }

  /**
   * The partition as stored after a visitor's act that moved no clock and took no revision, but wrote
   * facts of theirs, which `record` folds onto the act's place. The clock is as the act found it.
   */
  record(record: (state: WorldState) => WorldState): LivePartitionCommit | undefined {
    const world = this.#world;
    if (world === undefined) return undefined;
    const place = this.#place;
    this.#place = undefined;
    const { simulationTime } = this.#found!.current();
    const recorded = (state: WorldState) => createWorldState({ ...record(state), simulationTime });
    if (place === undefined) world.adopt(recorded(world.state));
    else
      try {
        place.stage(recorded(place.state)).commit();
      } catch (error) {
        // The first visitor of a world changes how it is rowed, which only the whole state can.
        if (!(error instanceof StagingFailed && error.failure instanceof NotOnAPlace)) throw error;
        world.adopt(recorded(world.state));
      }
    return this.encode(this.#document);
  }

  /**
   * The partition as stored after an act that changes none of it: a clock the act only passed is put
   * back. Its world need not be live, so a control of the clock or the rules leaves that, and the
   * checks of the whole state, to the first act on the world.
   */
  unchanged(): LivePartitionCommit {
    this.#release();
    return this.#world === undefined
      ? {
          state: encodePartitionState(this.#document),
          rowChanges: { put: this.#movedOf(this.#document.state), removed: [] },
        }
      : this.encode(this.#document, true);
  }

  /** Ends the act: keeps what `encode` gave, or puts the partition back as the act found it. */
  settle(kept: boolean): void {
    this.#release();
    const hold = this.#hold;
    const next = this.#next;
    const found = this.#found;
    const amended = this.#amended;
    this.#amended = undefined;
    this.#hold = undefined;
    this.#found = undefined;
    this.#next = undefined;
    if (kept) {
      hold?.keep();
      this.#unstored = new Set();
      if (next !== undefined) this.#document = this.#beside(next);
      if (amended !== undefined) this.#document = amended;
      return;
    }
    try {
      hold?.undo();
    } catch {
      // The rows may be back without their indexes, or not back at all (a hold the act left open): the
      // next act opens afresh the world this one found.
      this.#document = { ...this.#document, state: found!.state() };
      this.#world = undefined;
    }
  }

  /** The document with `beside`; while the world is live, only it says what the state is. */
  #beside({ schedules, randomState }: Beside): PartitionStateDocument {
    return { state: this.#document.state, schedules, randomState };
  }
}

export type { PlaceSeeds };

/** A state read once and kept for the looks after it, which acts never move. */
export class KeptState {
  #world: LiveWorld | undefined;

  constructor(private readonly state: WorldState) {}

  get visitors(): WorldVisitors {
    return visitorsOf(this.state);
  }

  /** As `LivePartition.glance`. Only the first look pays for the state's rows and indexes. */
  glance(seeds: PlaceSeeds): WorldState {
    this.#world ??= LiveWorld.from(this.state);
    const place = this.#world.place(seeds);
    place.release();
    return place.state;
  }
}
