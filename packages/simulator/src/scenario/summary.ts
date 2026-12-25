import { RESOURCE_KINDS, type WorldState } from "@clockgrove/domain";
import { canonicalBytes } from "@clockgrove/kernel";
import type { StreamSummary } from "./bundle.js";
import { compareText, plain, type Rec } from "./support.js";

/** Records hashed per batch. Batches cut by record index, so call and chunk boundaries do not matter. */
export const STREAM_BATCH = 1024;

/**
 * A bounded stand-in for an ordered record list: the record count and a chained SHA-256 digest
 * `digest = sha256(canonicalBytes([previous, batch]))` over consecutive batches of `STREAM_BATCH`
 * records (`previous` starts as null; the last, possibly empty, batch closes the chain). Two equal
 * record lists always give equal digests, however they were pushed.
 */
export class DigestStream {
  private digest: string | null = null;
  private pending: unknown[] = [];
  private count = 0;

  constructor(
    private readonly sha256: (bytes: Uint8Array) => Promise<string>,
    /** When given, every record is also hashed into these blocks, in order. */
    readonly blocks?: EventBlockTree,
  ) {}

  push(record: unknown): void {
    this.pending.push(record);
    this.count += 1;
  }

  /** Hashes every complete batch, keeping at most `STREAM_BATCH - 1` records pending. */
  async drain(): Promise<void> {
    let offset = 0;
    while (this.pending.length - offset >= STREAM_BATCH) {
      await this.fold(this.pending.slice(offset, offset + STREAM_BATCH));
      offset += STREAM_BATCH;
    }
    if (offset > 0) this.pending = this.pending.slice(offset);
  }

  /** Closes the chain with the remaining records and returns `{ count, digest }`. */
  async finish(): Promise<StreamSummary> {
    await this.drain();
    await this.fold(this.pending);
    this.pending = [];
    return { count: this.count, digest: this.digest };
  }

  private async fold(batch: readonly unknown[]): Promise<void> {
    this.digest = await this.sha256(canonicalBytes([this.digest, batch]));
    for (const record of batch) await this.blocks?.add(record);
  }
}

/** Hex characters kept per summarised event block hash (32 bits): they locate a difference only. */
export const SUMMARY_BLOCK_HEX = 8;
/** At most this many blocks per run; the block size doubles from one event until a run fits. */
export const SUMMARY_BLOCK_LIMIT = 4096;

/**
 * Hashes of a summarised run's events in consecutive blocks, so a reference miss can name where they
 * first differ without the events. A leaf is the first `SUMMARY_BLOCK_HEX` hex of
 * `sha256(canonicalBytes(record))`; a block of `size` events is the tree over its leaves, each node
 * the first `SUMMARY_BLOCK_HEX` hex of `sha256(left + right)` (hex text) and a node with no right half
 * its left one. So two neighbouring blocks of `size` combine into the block of `2 * size`.
 */
export class EventBlockTree {
  private size = 1;
  private blocks: string[] = [];
  private pending: string[] = [];

  constructor(private readonly sha256: (bytes: Uint8Array) => Promise<string>) {}

  async add(record: unknown): Promise<void> {
    if (this.pending.length === 0 && this.blocks.length === SUMMARY_BLOCK_LIMIT) {
      const merged: string[] = [];
      for (let index = 0; index < this.blocks.length; index += 2)
        merged.push(await this.node(this.blocks[index]!, this.blocks[index + 1]!));
      this.blocks = merged;
      this.size *= 2;
    }
    this.pending.push((await this.sha256(canonicalBytes(record))).slice(0, SUMMARY_BLOCK_HEX));
    if (this.pending.length === this.size) {
      this.blocks.push(await this.tree(this.pending));
      this.pending = [];
    }
  }

  /** `{ size, hashes }`: the concatenated block hashes, the last block possibly partial. */
  async finish(): Promise<{ size: number; hashes: string }> {
    const last = this.pending.length === 0 ? [] : [await this.tree(this.pending)];
    return { size: this.size, hashes: [...this.blocks, ...last].join("") };
  }

  private async node(left: string, right: string): Promise<string> {
    return (await this.sha256(new TextEncoder().encode(left + right))).slice(0, SUMMARY_BLOCK_HEX);
  }

  /** The block over `leaves`, the first leaves of a block of `size` (by default the current size). */
  private async tree(leaves: readonly string[], size = this.size): Promise<string> {
    if (size === 1) return leaves[0]!;
    const half = size / 2;
    const left = await this.tree(leaves.slice(0, half), half);
    return leaves.length <= half
      ? left
      : this.node(left, await this.tree(leaves.slice(half), half));
  }
}

interface SubjectEntry {
  count: number;
  first: bigint;
  last: bigint;
}

/**
 * Per subject object and event type: how many events, and the first and last simulation time. Its
 * size grows with the objects and event types of the world, not with the horizon.
 */
export class SubjectTable {
  private readonly subjects = new Map<string, Map<string, SubjectEntry>>();

  add(objectId: string, type: string, time: bigint): void {
    let byType = this.subjects.get(objectId);
    if (byType === undefined) {
      byType = new Map();
      this.subjects.set(objectId, byType);
    }
    const entry = byType.get(type);
    if (entry === undefined) byType.set(type, { count: 1, first: time, last: time });
    else {
      entry.count += 1;
      entry.last = time;
    }
  }

  toRecords(idKey = "objectId"): readonly Rec[] {
    return [...this.subjects]
      .sort(([left], [right]) => compareText(left, right))
      .map(([id, byType]) =>
        plain({
          [idKey]: id,
          events: [...byType]
            .sort(([left], [right]) => compareText(left, right))
            .map(([type, entry]) => ({ type, ...entry })),
        }),
      );
  }
}

const RESOURCE_TYPES = new Set([
  "object.created",
  "object.retired",
  "resource.offered",
  "resource.consumed",
  "resource.appeared",
  "resource.spoiled",
  "resource.weather-integrated",
  "growth.stage-changed",
  "plot.watered",
  "resource.boundary-exchanged",
  "resource.boundary-paid",
  "resource.purchase-granted",
  "resource.purchase-refunded",
  "amount.made",
  "amount.settled",
  "lifecycle.died",
]);

const big = (value: unknown): bigint => BigInt(value as number | bigint | string);

/**
 * The simulator's own ledger of resource quantity, kept apart from the kernel's conservation
 * invariant: per event type, the net signed quantity it added to the world's total of each resource
 * kind. Transfers, and amounts divided and joined, move quantity between holders and net zero, so
 * they are not recorded.
 */
export class ResourceLedger {
  private readonly causes = new Map<string, Map<string, bigint>>();
  private readonly initial: Record<string, bigint>;

  constructor(seed: WorldState) {
    this.initial = Object.fromEntries(RESOURCE_KINDS.map((kind) => [kind, 0n]));
    for (const entity of seed.entities)
      if (entity.resource !== undefined)
        this.initial[entity.resource.kind] =
          this.initially(entity.resource.kind) + big(entity.resource.quantity);
  }

  /** What the world began with; a pack may name a kind `constructor`, so only own kinds are read. */
  private initially(kind: string): bigint {
    return Object.hasOwn(this.initial, kind) ? this.initial[kind]! : 0n;
  }

  add(event: { readonly type: string; readonly payload: unknown }): void {
    if (!RESOURCE_TYPES.has(event.type)) return;
    const payload = event.payload as Rec;
    let kind = payload.kind as string | null | undefined;
    let delta: bigint;
    switch (event.type) {
      case "object.created": {
        const resource = (payload.object as Rec).resource as Rec | undefined;
        if (resource === undefined) return;
        kind = resource.kind as string;
        delta = big(payload.quantityAdded);
        break;
      }
      case "object.retired":
        delta = -big(payload.quantityRemoved);
        break;
      case "resource.consumed":
      case "resource.spoiled":
      case "resource.purchase-refunded":
        delta = -big(payload.quantity);
        break;
      case "lifecycle.died": {
        const lost = payload.lost as Rec | undefined;
        if (lost === undefined) return;
        kind = lost.kind as string;
        delta = -big(lost.quantity);
        break;
      }
      case "resource.weather-integrated":
        kind = "water";
        delta = big(payload.collected) - big(payload.evaporated);
        break;
      case "growth.stage-changed": {
        const produced = payload.yield as Rec | undefined;
        const spoiled = payload.spoiled as Rec | undefined;
        if (produced === undefined && spoiled === undefined) return;
        kind = "food";
        delta = big(produced?.quantity ?? 0) - big(spoiled?.quantity ?? 0);
        break;
      }
      case "plot.watered":
        kind = "water";
        delta = -big(payload.quantity);
        break;
      case "amount.made": {
        // One event uses up some kinds and makes another: each is a cause of its own kind.
        const made = payload.made as Rec;
        for (const used of payload.used as readonly Rec[])
          this.count(event.type, used.kind as string, -big(used.quantity));
        kind = made.kind as string;
        delta = big(made.quantity);
        break;
      }
      case "amount.settled":
        delta = big(payload.quantity) * (payload.change === "make" ? 1n : -1n);
        break;
      case "resource.boundary-exchanged":
        delta = big(payload.quantity) * (payload.direction === "import" ? 1n : -1n);
        break;
      default:
        delta = big(payload.quantity);
    }
    if (kind === undefined || kind === null) return;
    this.count(event.type, kind, delta);
  }

  private count(type: string, kind: string, delta: bigint): void {
    const byType = this.causes.get(kind) ?? new Map<string, bigint>();
    byType.set(type, (byType.get(type) ?? 0n) + delta);
    this.causes.set(kind, byType);
  }

  toRecords(): readonly Rec[] {
    // Food and water first, as every world has them; then the kinds a pack declares, by name.
    const declared = new Set([...Object.keys(this.initial), ...this.causes.keys()]);
    for (const kind of RESOURCE_KINDS) declared.delete(kind);
    return [...RESOURCE_KINDS, ...[...declared].sort(compareText)].map((kind) => ({
      kind,
      initial: this.initially(kind),
      causes: [...(this.causes.get(kind) ?? [])]
        .sort(([left], [right]) => compareText(left, right))
        .map(([type, quantity]) => ({ type, quantity })),
    }));
  }
}
