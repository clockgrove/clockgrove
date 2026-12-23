import { createHash, randomUUID } from "node:crypto";
import type { BlobStore, FileEntry, FileStore } from "@clockgrove/grovestore";
import { openFiles } from "@clockgrove/grovestore";
import type {
  Appeal,
  HeldItem,
  Keeper,
  KeptItem,
  Ledger,
  LedgerState,
  MediaKind,
} from "./ports.js";
import type { UsedTokens } from "./tickets.js";

/** A link to a kept item lasts 5 minutes: enough to start a download. */
export const LINK_EXPIRES_IN_S = 300;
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

/** Erases every entry under `name` at once, its blob too when no other entry uses it. */
async function eraseName(files: FileStore, name: string): Promise<void> {
  for (const entry of await collect(files.byName(name, limit())))
    await files.erase(entry.id, { keepWrittenWithinMs: 0, ...limit() });
}

/** Resolves only when no entry is under `name` and no blob any of them named is left unshared. */
async function confirmGone(files: FileStore, store: BlobStore, name: string, hashes: Set<string>) {
  if ((await collect(files.byName(name, limit()))).length > 0)
    throw new Error("The store still holds an entry for this item");
  for (const hash of hashes)
    if (
      (await collect(files.withHash(hash, limit()))).length === 0 &&
      (await store.has(hash, limit()))
    )
      throw new Error("The store still holds this item's bytes");
}

/**
 * The owner's GroveStore stores. The holding store keeps unfinished uploads as `held/<id>`; the
 * owner's bucket expires its prefix after a day. The kept store keeps finished items as
 * `items/<id>`. They must be different stores; both must list and remove, and the kept store must
 * share.
 */
export interface GroveStores {
  readonly hold: BlobStore;
  readonly kept: BlobStore;
}

/**
 * A Keeper over GroveStore 1.2. GroveStore has no conditional put; its one atomic conditional step
 * is `removeIf` on a blob. So each id has two marker blobs in the kept store, whose bytes name the
 * id only, and which nothing sweeps or expires:
 *
 * - the hold token: `finish` and `eraseHeld` both try to remove it, and the one that removes it
 *   decides whether the item is kept or erased;
 * - the kept key: `erase` removes it first, so a write that lands later can never make a kept item.
 *
 * An item is kept when its `items/<id>` entry and its kept key are present and its hold token is
 * gone. Every store call has its own time limit, so every write settles and the desk erases again
 * once it does.
 */
export function groveKeeper(stores: GroveStores): Keeper {
  const { hold, kept } = stores;
  if (hold === kept || hold.uri === kept.uri)
    throw new Error("The holding store and the kept store must be different stores");
  if (!hold.list || !hold.removeIf || !kept.removeIf || !kept.list)
    throw new Error("Both stores must list and remove blobs");
  const keptRemoveIf = kept.removeIf.bind(kept);
  const holdFiles = openFiles(hold);
  const keptFiles = openFiles(kept);
  const token = (id: string) => sha256(encoder.encode(`clockgrove media-desk hold token ${id}\n`));
  const key = (id: string) => sha256(encoder.encode(`clockgrove media-desk kept key ${id}\n`));
  const heldName = (id: string) => `held/${id}`;
  const keptName = (id: string) => `items/${id}`;
  const removeMarker = (hash: string) => keptRemoveIf(hash, { notWrittenAfter: ANY_TIME }, limit());

  async function isKept(id: string): Promise<FileEntry | undefined> {
    const entry = await keptFiles.latest(keptName(id), limit());
    if (entry === undefined) return undefined;
    if (await kept.has(token(id), limit())) return undefined;
    if (!(await kept.has(key(id), limit()))) return undefined;
    return entry;
  }

  async function eraseAll(id: string): Promise<void> {
    // The kept key goes first: from here on nothing under this id is ever a kept item.
    await removeMarker(key(id));
    await removeMarker(token(id));
    const named = async (files: FileStore, name: string) =>
      new Set((await collect(files.byName(name, limit()))).map((entry) => entry.hash));
    const holdHashes = await named(holdFiles, heldName(id));
    const keptHashes = await named(keptFiles, keptName(id));
    await eraseName(holdFiles, heldName(id));
    await eraseName(keptFiles, keptName(id));
    await confirmGone(holdFiles, hold, heldName(id), holdHashes);
    await confirmGone(keptFiles, kept, keptName(id), keptHashes);
    if ((await kept.has(token(id), limit())) || (await kept.has(key(id), limit())))
      throw new Error("The store still holds this item's markers");
  }

  return {
    async keep(id, kind, bytes) {
      checkId(id);
      const contentType = CONTENT_TYPE[kind];
      await kept.put(encoder.encode(`clockgrove media-desk hold token ${id}\n`), limit());
      // The file itself is what the holding place lists, so a write that lands late is found.
      await holdFiles.put(bytes, {
        name: heldName(id),
        contentType,
        metadata: { kind },
        expiresAt: new Date(Date.now() + HOLD_EXPIRES_MS),
        ...limit(),
      });
      await kept.put(encoder.encode(`clockgrove media-desk kept key ${id}\n`), limit());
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
        metadata: { kind },
        ...limit(),
      });
      // The one step that decides: only a finish that removes the hold token makes a kept item.
      const decided = await removeMarker(token(id));
      if (decided.status !== "removed" || !(await kept.has(key(id), limit()))) {
        await eraseAll(id);
        throw new Error("The item was no longer held");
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
      // The holding store holds only work in flight, so a full sweep of it stays small. No marker
      // lives there: what decides an item is in the kept store.
      for await (const _ of holdFiles.sweep({
        delete: true,
        checkMarkers: true,
        keepWrittenWithinMs: olderThanMs,
        ...limit(),
      }));
    },

    async eraseHeld(id) {
      checkId(id);
      const decided = await removeMarker(token(id));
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

    async link(id) {
      if (typeof id !== "string" || !ID.test(id)) return undefined;
      const entry = await isKept(id);
      if (entry === undefined || !kept.share) return undefined;
      const link = await kept.share(entry.hash, {
        expiresInS: LINK_EXPIRES_IN_S,
        disposition: "attachment",
        ...(entry.contentType === undefined ? {} : { contentType: entry.contentType }),
        ...limit(),
      });
      return { url: link.url, expiresInS: link.expiresInS };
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

function parseLedger(bytes: Uint8Array): LedgerState {
  const state = JSON.parse(new TextDecoder().decode(bytes)) as LedgerState;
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
    );
  if (!ok) throw new Error("The stored ledger is not a desk ledger");
  return state;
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

/**
 * Counts, spend and appeals in the kept store, fenced by epoch. `load` claims the next epoch and
 * reads the newest epoch that saved; `save` writes under its own epoch. A desk that starts later
 * claims a higher epoch, so a closed or replaced desk's late save is never read again. Two desks
 * that claim the same epoch at once both refuse to start.
 */
export function groveLedger(store: BlobStore): Ledger {
  const files = openFiles(store);
  let epoch: number | undefined;
  let last: string | undefined;
  let tidied = false;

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
        const latest = await files.latest(`desk/ledger/${epochName(saved)}`);
        if (latest !== undefined) return parseLedger(await readAll(await files.read(latest)));
      }
      return undefined;
    },

    async save(state) {
      if (epoch === undefined) throw new Error("Load the ledger before saving it");
      const entry = await files.put(JSON.stringify(state), {
        name: `desk/ledger/${epochName(epoch)}`,
        contentType: "application/json",
        ...(last === undefined ? {} : { replaces: last }),
      });
      last = entry.id;
      if (!tidied) {
        // Older epochs are read no more once this one has saved.
        for (const prefix of ["desk/ledger/", "desk/epochs/"])
          for (const [older, entries] of await epochsUnder(files, prefix))
            if (older < epoch)
              for (const old of entries) await files.erase(old.id, { keepWrittenWithinMs: 0 });
        tidied = true;
      }
    },
  };
}

/**
 * Used token ids, shared by every desk on the store and kept across restarts until each token
 * expires. GroveStore has no conditional put, so a claim writes its own entry and then lists the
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
      await files.put(randomUUID(), {
        name: `${place(jti)}${randomUUID()}`,
        expiresAt: new Date(expS * 1000),
      });
      const claims = await collect(files.find({ prefix: place(jti) }));
      return claims.length === 1;
    },

    async sweep(atMs) {
      for await (const entry of files.find({ prefix: "used/" }))
        if (entry.expiresAt !== undefined && entry.expiresAt.getTime() <= atMs)
          await files.erase(entry.id, { keepWrittenWithinMs: 0 });
    },
  };
}
