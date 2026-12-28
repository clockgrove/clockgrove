import { createHash, randomUUID } from "node:crypto";
import type { BlobStore, FileEntry, FileStore } from "@clockgrove/grovestore";
import { openFiles } from "@clockgrove/grovestore";
import { decodeJwt } from "jose";
import type { DeskAnswer, DeskAnswers } from "./answers.js";
import type {
  Appeal,
  HeldItem,
  Keeper,
  KeptItem,
  Ledger,
  LedgerState,
  MediaKind,
  PaintingShelf,
} from "@clockgrove/media-factory/ports.js";
import type { UsedTokens } from "./tickets.js";

/**
 * Decision: a kept file is read for at most 5 minutes, as fast as the player takes it: the largest
 * photo in that time needs under 1 Mbit/s.
 */
const FILE_READ_MS = 300_000;
/** A held file's GroveStore expiry; the bucket's rule on the holding prefix removes it too. */
export const HOLD_EXPIRES_MS = 86_400_000;
// `removeIf` removes only a blob not written after this time: any blob.
const ANY_TIME = Number.MAX_SAFE_INTEGER;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTENT_TYPE: Record<MediaKind, KeptItem["contentType"]> = {
  photo: "image/jpeg",
  sound: "audio/mp4",
};

const encoder = new TextEncoder();
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function checkId(id: string): string {
  if (typeof id !== "string" || !ID.test(id)) throw new Error("An item id is a random UUID");
  return id;
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Each store call gets its own limit; GroveStore settles an aborted write within a second. */
export const STORE_CALL_MS = 20_000;
const limit = () => ({ signal: AbortSignal.timeout(STORE_CALL_MS) });
/** How often `tidy` also looks through the kept store, which grows with every kept item. */
export const KEPT_TIDY_EVERY_MS = 3_600_000;

/**
 * Where a store keeps its blobs, for comparing two stores: the scheme, the bucket or host and the
 * path, with repeated and trailing slashes and any query left out. GroveStore reads
 * `s3://bucket/media` and `s3://bucket/media/` as one place.
 */
export function storeLocation(uri: string): string {
  const url = new URL(uri);
  const path = decodeURIComponent(url.pathname).split("/").filter(Boolean).join("/");
  return `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}/${path}`;
}

/** True when one store's place is the other's or lies inside it. */
export function storesOverlap(a: string, b: string): boolean {
  const inside = (place: string) => `${place.replace(/\/$/, "")}/`;
  const x = inside(storeLocation(a));
  const y = inside(storeLocation(b));
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * Erases every entry under `name` at once, its blob too when no other entry uses it. GroveStore
 * journals an entry's removal and drops the journal last; `removeName` finishes any journal an
 * earlier erase left when its blob delete failed. That blob is deleted by `confirmGone`.
 */
async function eraseName(files: FileStore, name: string): Promise<void> {
  for (const entry of await collect(files.byName(name, limit())))
    await files.erase(entry.id, { keepWrittenWithinMs: 0, ...limit() });
  await files.removeName(name, limit());
}

/**
 * Sweeps `hash` alone: its expired entries and every marker whose entry is gone, then its blob once
 * nothing live names it. GroveStore's sweep keeps no journal: a step that fails leaves a marker or a
 * blob, which the next sweep lists again.
 */
async function sweepHash(files: FileStore, hash: string): Promise<void> {
  const next = BigInt(`0x${hash}`) + 1n;
  const before = next < 1n << 256n ? next.toString(16).padStart(64, "0") : undefined;
  for await (const _ of files.sweep({
    from: hash,
    ...(before === undefined ? {} : { before }),
    delete: true,
    checkMarkers: true,
    keepWrittenWithinMs: 0,
    ...limit(),
  }));
}

/**
 * Resolves only when no entry is under `name` and each blob in `hashes` is gone, unless a live entry
 * under another name still uses it. GroveStore writes a blob's marker before its name, so a failed
 * name write leaves a marker whose entry is gone: the sweep of that hash removes such markers and
 * then the blob, a blob delete that failed after its entry went included. Every kept file's bytes
 * are the cleaner's own, so in the desk no other entry names them.
 */
async function confirmGone(files: FileStore, store: BlobStore, name: string, hashes: Set<string>) {
  if ((await collect(files.byName(name, limit()))).length > 0)
    throw new Error("The store still holds an entry for this item");
  for (const hash of hashes) {
    await sweepHash(files, hash);
    const users = await collect(files.withHash(hash, limit()));
    if (users.some((user) => user.name === name))
      throw new Error("The store still holds an entry for this item");
    if (users.length === 0 && (await store.has(hash, limit())))
      throw new Error("The store still holds this item's bytes");
  }
}

/**
 * The owner's GroveStore stores. The holding store keeps unfinished uploads as `held/<id>`; the
 * owner's bucket expires its prefix after a day. The kept store keeps finished items as
 * `items/<id>`. They must be different places, neither inside the other; both must list and
 * remove.
 */
export interface GroveStores {
  readonly hold: BlobStore;
  readonly kept: BlobStore;
}

/**
 * A Keeper over GroveStore 1.2. GroveStore has no conditional put; its one atomic conditional step
 * is `removeIf` on a blob. So each id has up to two marker blobs in the kept store, whose bytes name
 * the id only:
 *
 * - the hold token, written by `keep`: `finish` and `eraseHeld` both try to remove it, and the one
 *   that removes it decides whether the item is kept or erased;
 * - the kept key, written by `finish` only after it removed the hold token: it is the lasting
 *   proof that a finish decided, so an erase whose answer was lost is never read as a finish.
 *   `erase` removes it first, so nothing under the id is a kept item from then on.
 *
 * An item is kept when its `items/<id>` entry and its kept key are present and its hold token is
 * gone. Every kept file's bytes are its own (the cleaner adds fresh random bytes), so no other
 * item names its blob. Before an erase removes any entry it records the blobs those entries name
 * under `erasing/<id>`, and drops the record only once each blob is confirmed gone, so a blob whose
 * delete failed is found again after a restart. A record is written already expired, so it is
 * dropped by a sweep of its own hash, which keeps no journal; an erase that dropped it never leaves
 * a removal behind that no name leads to. `tidy` also looks through the kept store: it
 * finishes every recorded erase, erases each `items/<id>` that isn't a kept item, and deletes every
 * blob no entry uses (a write that landed without its name, a replaced ledger) and every marker no
 * item needs.
 */
export function groveKeeper(stores: GroveStores): Keeper {
  const { hold, kept } = stores;
  if (hold === kept || storesOverlap(hold.uri, kept.uri))
    throw new Error("The holding store and the kept store must be different stores");
  if (!hold.list || !hold.removeIf || !kept.removeIf || !kept.list)
    throw new Error("Both stores must list and remove blobs");
  const keptRemoveIf = kept.removeIf.bind(kept);
  const holdFiles = openFiles(hold);
  const keptFiles = openFiles(kept);
  const tokenBytes = (id: string) => encoder.encode(`clockgrove media-desk hold token ${id}\n`);
  const keyBytes = (id: string) => encoder.encode(`clockgrove media-desk kept key ${id}\n`);
  const token = (id: string) => sha256(tokenBytes(id));
  const key = (id: string) => sha256(keyBytes(id));
  const heldName = (id: string) => `held/${id}`;
  const keptName = (id: string) => `items/${id}`;
  const erasingName = (id: string) => `erasing/${id}`;
  const removeMarker = (hash: string) => keptRemoveIf(hash, { notWrittenAfter: ANY_TIME }, limit());
  let keptTidiedAt: number | undefined;

  async function isKept(id: string): Promise<FileEntry | undefined> {
    const entry = await keptFiles.latest(keptName(id), limit());
    if (entry === undefined) return undefined;
    if (await kept.has(token(id), limit())) return undefined;
    if (!(await kept.has(key(id), limit()))) return undefined;
    return entry;
  }

  /** The hashes earlier erases of `id` recorded, and the hashes of their records. */
  async function recorded(id: string): Promise<{ hashes: string[]; records: string[] }> {
    const hashes: string[] = [];
    const records: string[] = [];
    for (const entry of await collect(keptFiles.byName(erasingName(id), limit()))) {
      records.push(entry.hash);
      const saved = JSON.parse(
        new TextDecoder().decode(await readAll(await keptFiles.read(entry, limit()))),
      ) as { hashes?: unknown };
      for (const hash of Array.isArray(saved.hashes) ? saved.hashes : [])
        if (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)) hashes.push(hash);
    }
    return { hashes, records };
  }

  /**
   * The held file and its kept copy have the same bytes, so the same hash, and every kept file's
   * bytes are its own. The held entries are read first and the kept ones second; a finish drops its
   * held entry only after its kept one is published, so one of the two reads sees the hash. The
   * union is recorded before any entry goes, and confirmed gone in both stores.
   */
  async function eraseAll(id: string): Promise<void> {
    // The kept key goes first: from here on nothing under this id is ever a kept item.
    await removeMarker(key(id));
    await removeMarker(token(id));
    const named = async (files: FileStore, name: string) =>
      (await collect(files.byName(name, limit()))).map((entry) => entry.hash);
    const before = await recorded(id);
    const heldHashes = await named(holdFiles, heldName(id));
    const keptHashes = await named(keptFiles, keptName(id));
    const hashes = new Set([...before.hashes, ...heldHashes, ...keptHashes]);
    if ([...hashes].some((hash) => !before.hashes.includes(hash))) {
      // Recorded before any entry goes, so a blob left by a failed delete is found again later.
      const entry = await keptFiles.put(JSON.stringify({ hashes: [...hashes] }), {
        name: erasingName(id),
        contentType: "application/json",
        expiresAt: new Date(),
        ...limit(),
      });
      before.records.push(entry.hash);
    }
    await eraseName(holdFiles, heldName(id));
    await eraseName(keptFiles, keptName(id));
    await confirmGone(holdFiles, hold, heldName(id), hashes);
    await confirmGone(keptFiles, kept, keptName(id), hashes);
    if ((await kept.has(token(id), limit())) || (await kept.has(key(id), limit())))
      throw new Error("The store still holds this item's markers");
    // Every blob is confirmed gone, so the record of them can go too: by a sweep, never a journal.
    for (const record of before.records) await sweepHash(keptFiles, record);
  }

  /** Finishes recorded erases and erases unfinished items, then deletes what no entry uses. */
  async function tidyKept(olderThanMs: number): Promise<void> {
    const oldest = Date.now() - olderThanMs;
    const idOf = (name: string | undefined, prefix: string) => {
      const id = name?.slice(prefix.length) ?? "";
      return ID.test(id) ? id : undefined;
    };
    const erasing = new Set<string>();
    for await (const entry of keptFiles.find({ prefix: "erasing/" }, limit())) {
      const id = idOf(entry.name, "erasing/");
      if (id !== undefined && entry.storedAt.getTime() < oldest) erasing.add(id);
    }
    const keys = new Set<string>();
    for await (const entry of keptFiles.find({ prefix: "items/" }, limit())) {
      const id = idOf(entry.name, "items/");
      if (id === undefined) continue;
      if ((await isKept(id)) !== undefined) keys.add(key(id));
      else if (entry.storedAt.getTime() < oldest) erasing.add(id);
    }
    for (const id of erasing) await eraseAll(id);
    // The sweep below also drops every erase record (each is written expired). One whose erase is
    // still running or failed just now loses nothing: its blobs, once no entry names them, are
    // unused, and this sweep or the next deletes them.
    const tokens = new Set<string>();
    for await (const entry of holdFiles.find({ prefix: "held/" }, limit())) {
      const id = idOf(entry.name, "held/");
      if (id !== undefined) tokens.add(token(id));
    }
    // Markers are blobs no entry names: keep those a held or kept item still needs.
    for await (const _ of keptFiles.sweep({
      delete: true,
      checkMarkers: true,
      keepWrittenWithinMs: olderThanMs,
      keep: (hash) => keys.has(hash) || tokens.has(hash),
      ...limit(),
    }));
  }

  // A cursor over names, not a materialized list. Count every storage entry, even an
  // unrelated issuer or a finish marker. Restart at the beginning after a full rotation.
  async function* names(signal: AbortSignal) {
    for (const [files, prefix] of [
      [keptFiles, "items/"],
      [holdFiles, "held/"],
      [keptFiles, "answers/"],
    ] as const)
      for await (const entry of files.find({ prefix }, { signal })) yield { entry, prefix };
  }
  let cursor: ReturnType<typeof names> | undefined;
  let controller = new AbortController();
  let reading = false;
  return {
    async inventory(max) {
      if (reading) return [];
      reading = true;
      const page = [];
      // The cursor can sleep between calls. Only time spent reading counts against the store deadline.
      const timer = setTimeout(() => controller.abort(), STORE_CALL_MS);
      try {
        cursor ??= names(controller.signal);
        for (let i = 0; i < max; i++) {
          const next = await cursor.next();
          if (next.done) {
            cursor = undefined;
            break;
          }
          const { entry, prefix } = next.value;
          const item = entry.name?.slice(prefix.length);
          if (!item || !ID.test(item)) continue;
          if (prefix === "answers/") {
            // A words-only item's sole copy can be the desk's own stored receipt.
            try {
              const answer = JSON.parse(
                new TextDecoder().decode(
                  await readAll(await keptFiles.read(entry, { signal: controller.signal })),
                ),
              ) as DeskAnswer;
              if (answer.status !== "passed") continue;
              const { aud, sub, item: claimed } = decodeJwt(answer.receipt);
              if (claimed === item && typeof aud === "string" && sub)
                page.push({ item, world: aud, sender: sub });
            } catch {
              /* A concurrent erase can remove one answer. Revisit next rotation. */
            }
          } else {
            const { world, sender } = entry.metadata ?? {};
            if (world && sender) page.push({ item, world, sender });
          }
        }
        return page;
      } catch (error) {
        cursor = undefined;
        throw error;
      } finally {
        clearTimeout(timer);
        if (controller.signal.aborted) {
          controller = new AbortController();
          cursor = undefined;
        }
        reading = false;
      }
    },
    async keep(id, kind, bytes, origin) {
      checkId(id);
      const contentType = CONTENT_TYPE[kind];
      await kept.put(tokenBytes(id), limit());
      // The file itself is what the holding place lists, so a write that lands late is found.
      await holdFiles.put(bytes, {
        name: heldName(id),
        contentType,
        metadata: { kind, ...origin },
        expiresAt: new Date(Date.now() + HOLD_EXPIRES_MS),
        ...limit(),
      });
      return { id, kind, contentType };
    },

    async finish(id) {
      checkId(id);
      const held = await holdFiles.latest(heldName(id), limit());
      if (held === undefined) throw new Error("Nothing is held under this id");
      const kind = held.metadata?.kind;
      if (kind !== "photo" && kind !== "sound") throw new Error("The held file has no kind");
      const bytes = await readAll(await holdFiles.read(held, limit()));
      await keptFiles.put(bytes, {
        name: keptName(id),
        contentType: CONTENT_TYPE[kind],
        metadata: held.metadata ?? { kind },
        ...limit(),
      });
      // The one step that decides: only a finish that removes the hold token makes a kept item.
      const decided = await removeMarker(token(id));
      if (decided.status !== "removed") {
        await eraseAll(id);
        throw new Error("The item was no longer held");
      }
      // The lasting proof that this finish decided; written only by the finish that won.
      await kept.put(keyBytes(id), limit());
      if ((await keptFiles.latest(keptName(id), limit())) === undefined) {
        await eraseAll(id);
        throw new Error("The item was erased while it finished");
      }
      // The held copy is no longer needed; should this fail, the sweep erases it.
      await eraseName(holdFiles, heldName(id)).catch(() => undefined);
    },

    async list(): Promise<readonly HeldItem[]> {
      const held: HeldItem[] = [];
      for await (const entry of holdFiles.find({ prefix: "held/" }, limit())) {
        const id = entry.name?.slice("held/".length) ?? "";
        if (ID.test(id)) held.push({ id, at: entry.storedAt.getTime() });
      }
      return held;
    },

    async tidy(olderThanMs) {
      // The holding store holds only work in flight, so a full sweep of it stays small.
      for await (const _ of holdFiles.sweep({
        delete: true,
        checkMarkers: true,
        keepWrittenWithinMs: olderThanMs,
        ...limit(),
      }));
      // The kept store grows with every item, so it is looked through at start and then hourly.
      const now = Date.now();
      if (keptTidiedAt === undefined || now - keptTidiedAt >= KEPT_TIDY_EVERY_MS) {
        await tidyKept(olderThanMs);
        keptTidiedAt = now;
      }
    },

    async eraseHeld(id) {
      checkId(id);
      const decided = await removeMarker(token(id));
      // No kept key means no finish decided: whoever removed the token (this erase, perhaps on a
      // try whose answer was lost, or a finish that stopped before its key), the item goes.
      if (decided.status === "removed" || (await isKept(id)) === undefined) {
        await eraseAll(id);
        return;
      }
      // Kept: only the held copy a finish left behind goes.
      const hashes = new Set(
        (await collect(holdFiles.byName(heldName(id), limit()))).map((entry) => entry.hash),
      );
      await eraseName(holdFiles, heldName(id));
      await confirmGone(holdFiles, hold, heldName(id), hashes);
    },

    async origin(id) {
      checkId(id);
      const entry = await isKept(id);
      if (entry === undefined) return undefined;
      const { world, sender } = entry.metadata ?? {};
      return world === undefined || sender === undefined ? "unknown" : { world, sender };
    },

    async has(id) {
      checkId(id);
      const entry = await isKept(id);
      return entry !== undefined && (await kept.has(entry.hash, limit()));
    },

    async read(id) {
      if (typeof id !== "string" || !ID.test(id)) return undefined;
      const entry = await isKept(id);
      const kind = entry?.metadata?.kind;
      if (entry === undefined || (kind !== "photo" && kind !== "sound")) return undefined;
      const signal = AbortSignal.timeout(FILE_READ_MS);
      const bytes = await keptFiles.read(entry, { signal });
      return { contentType: CONTENT_TYPE[kind], size: entry.originalSize ?? entry.size, bytes };
    },

    async erase(id) {
      checkId(id);
      await eraseAll(id);
    },
  };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A snapshot's state, and the ids of the entries it carries for retiring. */
function parseLedger(bytes: Uint8Array): { state: LedgerState; retiring: string[] } {
  // `snapshot` is the random value that keeps two snapshots from sharing a blob.
  const {
    snapshot: _,
    retiring,
    ...state
  } = JSON.parse(new TextDecoder().decode(bytes)) as LedgerState & {
    snapshot?: string;
    retiring?: unknown;
  };
  const counts = state?.counts;
  const ok =
    counts !== undefined &&
    isCount(counts.held) &&
    isCount(counts.passed) &&
    isCount(counts.matched) &&
    typeof counts.refused === "object" &&
    counts.refused !== null &&
    Object.values(counts.refused).every(isCount) &&
    isCount(state.spentMicrousd) &&
    Array.isArray(state.appeals) &&
    state.appeals.every(
      (appeal: Appeal) =>
        typeof appeal?.id === "string" &&
        ["open", "upheld", "overturned"].includes(appeal.status) &&
        typeof appeal.category === "string",
    ) &&
    (state.playerMedia === undefined ||
      (Array.isArray(state.playerMedia) &&
        state.playerMedia.every(
          (hash) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash),
        ))) &&
    (state.paintings === undefined ||
      (Array.isArray(state.paintings) &&
        state.paintings.every(
          (count) =>
            typeof count?.world === "string" &&
            typeof count.model === "string" &&
            isCount(count.passed) &&
            isCount(count.failed),
        )));
  if (!ok) throw new Error("The stored ledger is not a desk ledger");
  const ids = Array.isArray(retiring) ? retiring : [];
  return { state, retiring: ids.filter((id): id is string => typeof id === "string") };
}

const EPOCH_DIGITS = 12;
const epochName = (epoch: number) => String(epoch).padStart(EPOCH_DIGITS, "0");

/** The epochs that have an entry under `prefix` + `<epoch>`, highest first. */
async function epochsUnder(files: FileStore, prefix: string): Promise<Map<number, FileEntry[]>> {
  const found = new Map<number, FileEntry[]>();
  for await (const entry of files.find({ prefix })) {
    const part = entry.name?.slice(prefix.length).split("/")[0] ?? "";
    if (!/^\d{12}$/.test(part)) continue;
    const epoch = Number(part);
    found.set(epoch, [...(found.get(epoch) ?? []), entry]);
  }
  return new Map([...found].sort(([a], [b]) => b - a));
}

/** Thrown by a save once a later desk has claimed the ledger: this desk may spend no more. */
export class LedgerFenced extends Error {}

/**
 * Counts, spend and appeals in the kept store, fenced by epoch. `load` claims the next epoch and
 * reads the newest earlier epoch that saved; `save` writes a new snapshot under its own epoch, then
 * lists the claims and fails, for good, once a higher epoch is claimed. A later desk writes its
 * claim before it reads the ledger, and a save lists the claims after it wrote, so either the later
 * desk reads that save or the save sees the later claim: two desks never both spend against one
 * balance. Two desks that claim the same epoch at once both refuse to start. Only a save that saw no
 * later claim erases, so a fenced desk erases nothing a later desk may still read.
 *
 * Every save lists what it replaces: this epoch's other snapshots and every older epoch's entries,
 * so a displaced desk's late snapshot goes at the next save. GroveStore drops an entry's removal
 * journal last, and once the name is gone only the entry's id leads to it. So the new snapshot
 * carries the id of each entry it retires, and of each earlier one not yet confirmed gone, before
 * any erase starts; a later save, or the next desk after a restart, erases them again.
 */
export function groveLedger(store: BlobStore): Ledger {
  const files = openFiles(store);
  const ledgerName = (epoch: number) => `desk/ledger/${epochName(epoch)}`;
  let epoch: number | undefined;
  let fenced = false;
  /** Ids this desk retires whose erase isn't confirmed yet. */
  let retiring = new Set<string>();

  const older = async (mine: number) =>
    [
      ...(await epochsUnder(files, "desk/ledger/")),
      ...(await epochsUnder(files, "desk/epochs/")),
    ].flatMap(([at, entries]) => (at < mine ? entries : []));

  return {
    async load() {
      if (epoch !== undefined) throw new Error("A ledger is loaded once per desk");
      const claims = await epochsUnder(files, "desk/epochs/");
      const mine = (claims.keys().next().value ?? 0) + 1;
      await files.put(randomUUID(), { name: `desk/epochs/${epochName(mine)}/${randomUUID()}` });
      const rivals = await collect(files.find({ prefix: `desk/epochs/${epochName(mine)}/` }));
      if (rivals.length !== 1) throw new Error("Another desk claimed the ledger at the same time");
      epoch = mine;
      for (const saved of (await epochsUnder(files, "desk/ledger/")).keys()) {
        if (saved >= mine) continue;
        // Fails closed: an earlier desk saved, so its snapshot must be read, or the desk won't start.
        const latest = await files.latest(ledgerName(saved));
        if (latest === undefined) throw new Error("An earlier desk's ledger can't be read");
        const read = parseLedger(await readAll(await files.read(latest)));
        retiring = new Set(read.retiring);
        return read.state;
      }
      return undefined;
    },

    async save(state) {
      if (epoch === undefined) throw new Error("Load the ledger before saving it");
      if (fenced) throw new LedgerFenced("A later desk holds the ledger");
      const listed = [
        ...(await collect(files.byName(ledgerName(epoch), limit()))),
        ...(await older(epoch)),
      ];
      const pending = new Set(retiring);
      for (const old of listed) {
        pending.add(old.id);
        // A displaced desk's snapshot carries ids it never finished retiring: they are ours now.
        if (old.name !== ledgerName(epoch) && old.name?.startsWith("desk/ledger/"))
          for (const id of await files
            .read(old, limit())
            .then(readAll)
            .then((bytes) => parseLedger(bytes).retiring)
            .catch(() => []))
            pending.add(id);
      }
      await files.put(
        JSON.stringify({ ...state, snapshot: randomUUID(), retiring: [...pending] }),
        { name: ledgerName(epoch), contentType: "application/json", ...limit() },
      );
      const claims = await epochsUnder(files, "desk/epochs/");
      if ((claims.keys().next().value ?? 0) > epoch) {
        fenced = true;
        throw new LedgerFenced("A later desk holds the ledger");
      }
      // An erase that fails, at any step, stays pending and is carried by the next snapshot.
      for (const id of pending)
        await files
          .erase(id, { keepWrittenWithinMs: 0, ...limit() })
          .then(() => pending.delete(id))
          .catch(() => undefined);
      retiring = pending;
    },
  };
}

/**
 * Used token ids, shared by every desk on the store and kept across restarts until each token
 * expires. Each claim is written with its token's expiry, and an expired claim is dropped by a sweep
 * of its own hash, which keeps no journal. GroveStore has no conditional put, so a claim writes its own entry and then lists the
 * token's place: it wins only if its entry is the only one there. Two claims at the same moment
 * can both lose, which refuses one honest request; a token is never accepted twice.
 */
export function groveUsedTokens(
  store: BlobStore,
): UsedTokens & { sweep(atMs: number): Promise<void> } {
  const files = openFiles(store);
  const place = (jti: string) => `used/${sha256(encoder.encode(jti))}/`;
  return {
    async claim(jti, expS, atMs) {
      if (!Number.isFinite(expS) || expS * 1000 <= atMs) return false;
      const mine = `${place(jti)}${randomUUID()}`;
      await files.put(randomUUID(), { name: mine, expiresAt: new Date(expS * 1000), ...limit() });
      const claims = await collect(files.find({ prefix: place(jti) }, limit()));
      // Decided now, not at admission: the sweep removes only expired claims, so while the token
      // is unexpired after the listing, no earlier claim on it can have been swept before it.
      return claims.length === 1 && claims[0]?.name === mine && Date.now() < expS * 1000;
    },

    async sweep(atMs) {
      for await (const entry of files.find({ prefix: "used/" }, limit()))
        if (entry.expiresAt !== undefined && entry.expiresAt.getTime() <= atMs)
          await sweepHash(files, entry.hash);
    },
  };
}

/**
 * The desk's answers, shared by every desk on the store and kept across restarts until each
 * expires or its item is erased. An answer names its own item, so no two items' answers share a
 * blob, and an expired one is dropped by a sweep of its own hash, as used token claims are. That a
 * pass is finished is an entry of its own, so its late write can never be taken for a finished one.
 */
export function groveAnswers(
  store: BlobStore,
): DeskAnswers & { sweep(atMs: number): Promise<void> } {
  if (!store.removeIf) throw new Error("The store must remove blobs");
  const removeIf = store.removeIf.bind(store);
  const files = openFiles(store);
  const name = (item: string) => `answers/${checkId(item)}`;
  const finished = (item: string) => `${name(item)}/finished`;
  const live = async (named: string, atMs: number) => {
    const entry = await files.latest(named, limit());
    return (entry?.expiresAt?.getTime() ?? 0) > atMs ? entry : undefined;
  };
  return {
    async record(answer, untilMs) {
      await files.put(JSON.stringify(answer), {
        name: name(answer.item),
        contentType: "application/json",
        expiresAt: new Date(untilMs),
        ...limit(),
      });
    },

    async finish(item, untilMs) {
      // Its own bytes for each item, so that no two share a blob.
      await files.put(`finished ${item}`, {
        name: finished(item),
        contentType: "text/plain",
        expiresAt: new Date(untilMs),
        ...limit(),
      });
    },

    async read(item, atMs) {
      const entry = await live(name(item), atMs);
      if (entry === undefined) return undefined;
      const answer = JSON.parse(
        new TextDecoder().decode(await readAll(await files.read(entry, limit()))),
      ) as DeskAnswer;
      return answer.status === "passed" && (await live(finished(item), atMs)) === undefined
        ? { ...answer, unfinished: true }
        : answer;
    },

    async erase(item) {
      const names = [name(item), finished(item)];
      const named = async () =>
        (await Promise.all(names.map((one) => collect(files.byName(one, limit()))))).flat();
      // The bytes go first: until they are confirmed gone the name still leads to them, so an erase
      // that failed part way finds them again.
      for (const { hash } of await named()) {
        await removeIf(hash, { notWrittenAfter: ANY_TIME }, limit());
        if (await store.has(hash, limit())) throw new Error("The store still holds this answer");
      }
      for (const one of names) await eraseName(files, one);
      if ((await named()).length > 0) throw new Error("The store still names this answer");
    },

    async sweep(atMs) {
      for await (const entry of files.find({ prefix: "answers/" }, limit()))
        if (entry.expiresAt !== undefined && entry.expiresAt.getTime() <= atMs)
          await sweepHash(files, entry.hash);
    },
  };
}

const MOMENT = /^[0-9a-f]{64}$/;

/**
 * Paintings that passed their check, in the owner's kept store as `paintings/<moment>`: asking
 * again for a moment reads its painting back instead of painting it again. Why strips are kept the
 * same way as `strips/<chain>`, radio plays as `radio/<moment>` and made sounds as `sounds/<digest>`.
 */
export function groveShelf(
  store: BlobStore,
  shelf: "paintings" | "strips" | "radio" | "sounds" = "paintings",
): PaintingShelf {
  const files = openFiles(store);
  const name = (moment: string) => {
    if (!MOMENT.test(moment)) throw new Error("A moment is a SHA-256 in hex");
    return `${shelf}/${moment}`;
  };
  return {
    async read(moment) {
      const entry = await files.latest(name(moment), limit());
      if (entry === undefined) return undefined;
      const bytes = await readAll(await files.read(entry, limit()));
      return { bytes, mediaType: entry.contentType ?? "application/octet-stream" };
    },
    async put(moment, painting) {
      await files.put(painting.bytes, {
        name: name(moment),
        contentType: painting.mediaType,
        ...limit(),
      });
    },
  };
}
