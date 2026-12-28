import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BlobStore,
  fileAdapter,
  openBlobStore,
  openFiles,
  type StoreAdapter,
  type StoreBackend,
} from "@clockgrove/grovestore";
import { decodeJwt, importJWK, jwtVerify } from "jose";
import { describe, expect, it, vi } from "vitest";
import { noKnownImageMatcher } from "@clockgrove/media-factory/adapters/none.js";
import { memoryAnswers } from "../src/answers.js";
import { createDesk } from "../src/desk.js";
import { groveKeeper, groveLedger, groveUsedTokens, LedgerFenced } from "../src/keep.js";
import { emptyLedgerState } from "../src/ledger.js";
import { tellWorld } from "../src/tell.js";
import { createTicketBook } from "../src/tickets.js";
import { fixture, OWNER_TOKEN, recordedDeps, startDesk } from "./recorded.js";

const sound = await fixture("voice-memo.m4a");

/** Every file under `dir`, read from the folder itself rather than through GroveStore. */
async function scan(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
}

/**
 * A gate on writes whose key matches: the write waits until `open()`, then commits to the folder,
 * and its caller never hears back.
 */
function gate(matches: (key: string) => boolean, answers = false) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  let committed!: (key: string) => void;
  const landed = new Promise<string>((resolve) => (committed = resolve));
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => (reached = resolve));
  return { matches, answers, open, opened, landed, committed, waiting, reached };
}
type Gate = ReturnType<typeof gate>;

/** A record write or removal that fails once, as a bucket's transient error would. */
type RecordFault = { op: "put" | "remove"; match: (key: string) => boolean };
function faulted(faults: RecordFault[], op: RecordFault["op"], key: string) {
  const at = faults.findIndex((fault) => fault.op === op && fault.match(key));
  if (at === -1) return;
  faults.splice(at, 1);
  throw new Error("The bucket is briefly out");
}

/** A `file` store whose gated writes never answer. */
async function folderStore(
  gates: Gate[] = [],
  failDelete: Set<string> = new Set(),
  at = join(tmpdir(), "media-desk-store-"),
  beforeRead?: () => Promise<void>,
  failRecord: RecordFault[] = [],
): Promise<{ store: BlobStore; dir: string }> {
  const dir = at.endsWith("-") ? await mkdtemp(at) : at;
  const late = async (key: string, write: () => Promise<unknown>) => {
    const held = gates.find((g) => g.matches(key));
    if (held === undefined) return write();
    held.reached();
    await held.opened;
    const result = await write();
    held.committed(key);
    return held.answers ? result : new Promise(() => {});
  };
  // A blob delete in `failDelete` fails once, as a bucket's transient error would.
  const deleting =
    (remove: (hash: string, ...rest: unknown[]) => Promise<unknown>) =>
    async (hash: string, ...rest: unknown[]) => {
      if (failDelete.delete(hash)) throw new Error("The bucket is briefly out");
      return remove(hash, ...rest);
    };
  const adapter: StoreAdapter = {
    scheme: "folder",
    async open(uri, context) {
      const inner = await fileAdapter.open(new URL(`file://${uri.pathname}`), context);
      const records = inner.records;
      return new Proxy(inner, {
        get(target, property) {
          if (beforeRead && ["get", "getStream", "getRange"].includes(property as string)) {
            const read = Reflect.get(target, property, target) as (...a: unknown[]) => unknown;
            return async (...args: unknown[]) => (await beforeRead(), read.apply(target, args));
          }
          if (property === "put")
            return (hash: string, ...rest: unknown[]) =>
              late(`sha256/${hash}`, () =>
                (target.put as (...a: unknown[]) => Promise<void>)(hash, ...rest),
              );
          if ((property === "remove" || property === "removeIf") && target[property])
            return deleting(
              (target[property] as (...a: unknown[]) => Promise<unknown>).bind(target),
            );
          if (property === "records" && records)
            return {
              ...records,
              put: async (key: string, ...rest: unknown[]) => {
                faulted(failRecord, "put", key);
                return late(key, () =>
                  (records.put as (...a: unknown[]) => Promise<void>)(key, ...rest),
                );
              },
              get: records.get.bind(records),
              list: records.list.bind(records),
              remove: async (key: string, ...rest: unknown[]) => {
                faulted(failRecord, "remove", key);
                return (records.remove as (...a: unknown[]) => Promise<void>)(key, ...rest);
              },
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as StoreBackend;
    },
  };
  const store = await openBlobStore(`folder://${dir}`, { adapters: [adapter] });
  return { store, dir };
}

async function stores(
  gates: {
    hold?: Gate[];
    kept?: Gate[];
    failDelete?: Set<string>;
    failRecord?: RecordFault[];
  } = {},
) {
  const hold = await folderStore(gates.hold);
  const kept = await folderStore(
    gates.kept,
    gates.failDelete,
    undefined,
    undefined,
    gates.failRecord,
  );
  const books = await folderStore();
  return {
    hold,
    kept,
    books,
    keeper: groveKeeper({ hold: hold.store, kept: kept.store }),
    scanItems: async () => [...(await scan(hold.dir)), ...(await scan(kept.dir))],
  };
}

describe("a passed item is kept in the owner's store and erased from it", () => {
  it("keeps an unmatched photo after the remaining checks and serves only a signed read", async () => {
    const place = await stores();
    const set = await startDesk("clear", {
      matcher: noKnownImageMatcher,
      allowUnmatchedPhotos: true,
      keeper: place.keeper,
      ledger: groveLedger(place.books.store),
    });
    try {
      const { status, body } = await set.send("photo", "invited", fixture("heic-iphone7.heic"));
      expect(status).toBe(200);
      expect(body).toMatchObject({
        status: "passed",
        kind: "photo",
        keep: "file",
        receipt: expect.any(String),
      });
      expect(set.calls).toEqual(["classifier", "describer", "decider"]);
      expect(set.desk.counts().spentMicrousd).toBe(2530);
      const item = String(body.item);
      expect(await set.desk.file("not-a-token")).toBeUndefined();
      const file = await set.desk.file(await set.worldRequest("file", item));
      if (typeof file !== "object") throw new Error("expected a kept photo");
      const bytes = new Uint8Array(await new Response(file.bytes).arrayBuffer());
      expect([...bytes.slice(0, 3)]).toEqual([255, 216, 255]);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(
        (await openFiles(place.kept.store).latest(`items/${item}`))?.hash,
      );
    } finally {
      await set.close();
      await set.desk.close();
    }
  });

  it("keeps a passed recording, sends it only on its world's word and erases every copy", async () => {
    const place = await stores();
    const set = await recordedDeps("clear", {
      keeper: place.keeper,
      ledger: groveLedger(place.books.store),
      sweepEveryMs: 0,
    });
    const desk = await createDesk({
      ...set.deps,
      transcriber: {
        ...set.deps.transcriber,
        async transcribe(bytes, options) {
          const result = await set.deps.transcriber.transcribe(bytes, options);
          return { ...result, text: "By the mill.", times: [[12, 100, 1200]] };
        },
      },
    });
    const passed = await desk.intake(
      await set.worldTicket({ kind: "sound", mode: "invited" }),
      sound.slice(),
    );
    if (!("status" in passed)) throw new Error("the recording passes");
    expect(decodeJwt(passed.receipt)).toMatchObject({
      words: "By the mill.",
      times: [[12, 100, 1200]],
    });
    // Finished: nothing is left in the holding place, and the kept place holds the copy.
    expect(await scan(place.hold.dir)).toEqual([]);
    expect(await place.keeper.list()).toEqual([]);
    expect(await scan(place.kept.dir)).not.toEqual([]);

    const asked = await set.worldRequest("file", passed.item);
    const file = await desk.file(asked);
    if (typeof file !== "object") throw new Error("the desk sends the file");
    const bytes = new Uint8Array(await new Response(file.bytes).arrayBuffer());
    expect(file).toMatchObject({ contentType: "audio/mp4", size: bytes.length });
    // The kept copy: the recording's own bytes, cleaned.
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      (await openFiles(place.kept.store).latest(`items/${passed.item}`))?.hash,
    );
    // The same request again, one the world didn't sign, or one for another id or world gets none.
    expect(await desk.file(asked)).toBeUndefined();
    expect(await desk.file(await set.worldRequest("file", passed.item, "elsewhere"))).toBe(
      "not-found",
    );
    await expect(desk.file("not-a-token")).resolves.toBeUndefined();
    expect(await desk.file(await set.worldRequest("file", randomUUID()))).toBe("not-found");

    expect(await desk.erase(await set.worldRequest("erase", passed.item))).toBe(true);
    expect(await place.scanItems()).toEqual([]);
    expect(await place.keeper.read(passed.item)).toBeUndefined();
    await desk.close();
  });

  it("the owner deletes a kept item and tells its world, which can ask what the desk no longer keeps", async () => {
    const heard: { path: string | undefined; token: string }[] = [];
    let status = 200;
    const world = createServer((request, response) => {
      heard.push({ path: request.url, token: request.headers.authorization!.slice(7) });
      response.writeHead(status).end();
    });
    await new Promise<void>((resolve) => world.listen(0, "127.0.0.1", resolve));
    const { port } = world.address() as AddressInfo;
    const { keeper, kept } = await stores();
    const answers = memoryAnswers();
    const set = await startDesk("clear", {
      keeper,
      answers,
      tellWorld: tellWorld(`http://127.0.0.1:${port}`),
    });
    const ask = async (path: string, token: string, method = "POST", body?: object) => {
      const headers = { authorization: `Bearer ${token}` };
      const answer = await fetch(`${set.url}${path}`, {
        method,
        headers,
        ...(body && { body: JSON.stringify(body) }),
      });
      return [answer.status, await answer.json()];
    };
    const [first, second] = [
      (await set.send("sound", "invited", sound)).body.item as string,
      (await set.send("sound", "invited", sound)).body.item as string,
    ];
    const items = [first, second];
    const missing = async (forged = false) =>
      ask("/items/missing", await set.compareRequest(forged), "POST", { items });
    expect(await missing()).toEqual([200, { missing: [] }]);

    // Over HTTP the file goes only to the world's own request, once, and to nobody without one.
    const authorization = `Bearer ${await set.worldRequest("file", first)}`;
    const getFile = (headers = {}) => fetch(`${set.url}/file`, { method: "POST", headers });
    const sent = await getFile({ authorization });
    expect([sent.status, sent.headers.get("content-type")]).toEqual([200, "audio/mp4"]);
    expect(sent.headers.get("cache-control")).toBe("private, no-store");
    const size = (await sent.arrayBuffer()).byteLength;
    expect(size).toBeGreaterThan(1_000);
    expect(sent.headers.get("content-length")).toBe(String(size));
    expect((await getFile({ authorization })).status).toBe(401);
    expect((await getFile()).status).toBe(401);
    expect((await fetch(`${set.url}/links`, { method: "POST" })).status).toBe(404);

    const remove = (item: string, token = OWNER_TOKEN) =>
      ask(`/owner/items/${item}`, token, "DELETE");
    expect((await remove(first, "someone-else"))[0]).toBe(401);
    expect(await remove(first)).toEqual([200, { erased: true, told: true }]);
    expect(heard).toHaveLength(1);
    expect(heard[0]!.path).toBe("/v1/runtime/media/gone");
    const key = await importJWK(set.tickets.deskPublicKey, "EdDSA");
    const { payload } = await jwtVerify(heard[0]!.token, key, { typ: "media-gone+jwt" });
    expect(payload).toMatchObject({ aud: "wickerfold", sub: "player-7", item: first });
    expect(await missing()).toEqual([200, { missing: [first] }]);
    status = 503;
    // A store that fails to erase the answer kept for the world leaves a deletion to try again.
    await answers.record(
      { item: second, status: "passed", receipt: "its words" },
      Date.now() + 60_000,
    );
    const { erase } = answers;
    answers.erase = async () => Promise.reject(new Error("store"));
    expect((await remove(second))[0]).toBe(500);
    answers.erase = erase;
    expect(await remove(second)).toEqual([200, { erased: true, told: false }]);
    expect((await remove(second))[0]).toBe(404);
    expect(await scan(kept.dir)).toEqual([]);
    expect(await answers.read(second, Date.now())).toBeUndefined();

    // Only its world asks, and a store that can't answer says nothing about any item.
    expect((await missing(true))[0]).toBe(401);
    set.deps.keeper.has = async () => Promise.reject(new Error("store"));
    expect((await missing())[0]).toBe(500);
    await set.close();
    await new Promise<void>((resolve) => world.close(() => resolve()));
  });

  it("under `words`, keeps nothing: a photo and a recording whose receipts nobody registers leave no file", async () => {
    const place = await stores();
    const set = await recordedDeps("clear", {
      keeper: place.keeper,
      ledger: groveLedger(place.books.store),
      sweepEveryMs: 0,
    });
    const desk = await createDesk(set.deps);
    for (const [kind, bytes] of [
      ["photo", await fixture("heic-iphone7.heic")],
      ["sound", sound],
    ] as const) {
      const passed = await desk.intake(
        await set.worldTicket({ kind, mode: "invited", keep: "words" }),
        bytes.slice(),
      );
      if (!("status" in passed)) throw new Error(`the ${kind} passes`);
      expect(passed).toMatchObject({ keep: "words", words: expect.any(String) });
      expect(decodeJwt(passed.receipt)).toMatchObject({ item: passed.item, keep: "words" });
      expect(await desk.file(await set.worldRequest("file", passed.item))).toBe("not-found");
    }
    // No receipt was registered and nobody came back: both stores hold nothing of either file.
    expect(await place.scanItems()).toEqual([]);
    expect(await place.keeper.list()).toEqual([]);

    // The keep claim is under the ticket's signature: changed without signing again, it's refused.
    const [header, body, signature] = (
      await set.worldTicket({ kind: "sound", mode: "invited", keep: "words" })
    ).split(".");
    const claims = JSON.parse(Buffer.from(String(body), "base64url").toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, keep: "file" })).toString("base64url");
    expect(await desk.intake(`${header}.${forged}.${signature}`, sound.slice())).toMatchObject({
      error: "media-refused",
      category: "ticket",
    });
    expect(await place.scanItems()).toEqual([]);
    await desk.close();
  });

  it("refuses a ticket that doesn't say what may be kept", async () => {
    const set = await recordedDeps("clear");
    const desk = await createDesk(set.deps);
    const ticket = await set.worldTicket({ kind: "sound", mode: "invited", keep: null });
    expect(await desk.intake(ticket, sound.slice())).toMatchObject({ category: "ticket" });
    expect(set.calls).toEqual([]);
    await desk.close();
  });

  it("sends no unfinished item, and the id isn't made from the file", async () => {
    const place = await stores();
    const first = randomUUID();
    const second = randomUUID();
    await place.keeper.keep(first, "sound", sound);
    await place.keeper.keep(second, "sound", sound);
    expect(await place.keeper.read(first)).toBeUndefined();
    expect((await place.keeper.list()).map((item) => item.id).sort()).toEqual(
      [first, second].sort(),
    );
    await place.keeper.erase(first);
    // The same bytes under another id stay until that id is erased too.
    expect(await place.keeper.list()).toEqual([{ id: second, at: expect.any(Number) }]);
    await place.keeper.erase(second);
    expect(await place.scanItems()).toEqual([]);
  });
});

describe("the hold token decides between finishing and erasing", () => {
  it("a finish after the sweep erased the held item makes nothing", async () => {
    const place = await stores();
    const id = randomUUID();
    await place.keeper.keep(id, "photo", sound);
    await place.keeper.eraseHeld(id);
    await expect(place.keeper.finish(id)).rejects.toThrow();
    expect(await place.keeper.read(id)).toBeUndefined();
    expect(await place.scanItems()).toEqual([]);
  });

  it("an erase of the held place from a stale listing leaves a finished item", async () => {
    const place = await stores();
    const id = randomUUID();
    await place.keeper.keep(id, "photo", sound);
    await place.keeper.finish(id);
    await place.keeper.eraseHeld(id);
    expect(await place.keeper.read(id)).toMatchObject({ contentType: "image/jpeg" });
    await place.keeper.erase(id);
    expect(await place.scanItems()).toEqual([]);
  });

  it("a finish that copied and stopped before deciding is never sent, even after the holding store is swept", async () => {
    const place = await stores();
    const id = randomUUID();
    await place.keeper.keep(id, "sound", sound);
    // The copy a finish makes before it removes the hold token, and then nothing more.
    await openFiles(place.kept.store).put(sound, { name: `items/${id}`, contentType: "audio/mp4" });
    await place.keeper.tidy?.(0);
    expect(await place.keeper.read(id)).toBeUndefined();
    await place.keeper.eraseHeld(id);
    expect(await place.keeper.read(id)).toBeUndefined();
    expect(await place.scanItems()).toEqual([]);
  });

  it("refuses one store for both places", async () => {
    const { store } = await folderStore();
    expect(() => groveKeeper({ hold: store, kept: store })).toThrow("must be different stores");
  });

  it("a finish whose copy lands after the erase confirmed the id gone is never sent", async () => {
    const id = randomUUID();
    const copy = gate((key) => key.includes(`items/${id}`));
    const place = await stores({ kept: [copy] });
    await place.keeper.keep(id, "sound", sound);
    const finishing = place.keeper.finish(id);
    let settled = false;
    void finishing.then(
      () => (settled = true),
      () => (settled = true),
    );
    await place.keeper.erase(id);
    copy.open();
    await copy.landed;
    expect(await place.keeper.read(id)).toBeUndefined();
    expect(settled).toBe(false);
  });
});

describe("a write that lands after everyone gave up is found by looking", () => {
  it("a held write that commits after the erase confirmed and never answers is gone after the next sweep", async () => {
    // The held file's records wait, then commit and never answer.
    const late = gate((key) => key.includes("held/"));
    const place = await stores({ hold: [late] });
    let shift = 0;
    const set = await recordedDeps("clear", {
      keeper: place.keeper,
      ledger: groveLedger(place.books.store),
      deadlineMs: 300,
      sweepEveryMs: 0,
      now: () => Date.now() + shift,
    });
    const desk = await createDesk(set.deps);
    const ticket = await set.worldTicket({ kind: "sound", mode: "invited" });
    // The deadline passes once the write is under way, however long the check before it takes.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answering: ReturnType<typeof desk.intake>;
    try {
      answering = desk.intake(ticket, sound.slice());
      await late.waiting;
      vi.advanceTimersByTime(300);
    } finally {
      vi.useRealTimers();
    }
    const answer = await answering;
    expect(answer).toMatchObject({ category: "timeout" });
    // The desk's erasure confirmed nothing is held; only then does the write commit.
    await desk.settled();
    late.open();
    const id = /held\/([0-9a-f-]{36})/.exec(await late.landed)?.[1] ?? "";
    expect(await scan(place.hold.dir)).not.toEqual([]);
    expect(await desk.file(await set.worldRequest("file", id))).toBe("not-found");

    // Past the deadline by the desk's clock and by the store's.
    shift = 60_000;
    await new Promise((resolve) => setTimeout(resolve, 400));
    await desk.sweep();
    await desk.settled();
    expect(await place.scanItems()).toEqual([]);
    await desk.close();
  });

  it("a restarted desk erases what an earlier one left unfinished and keeps what it finished", async () => {
    const place = await stores();
    const finished = randomUUID();
    const unfinished = randomUUID();
    await place.keeper.keep(finished, "photo", sound);
    await place.keeper.finish(finished);
    await place.keeper.keep(unfinished, "sound", sound);

    const set = await recordedDeps("clear", {
      keeper: groveKeeper({ hold: place.hold.store, kept: place.kept.store }),
      ledger: groveLedger(place.books.store),
      sweepEveryMs: 0,
      now: () => Date.now() + 120_000,
    });
    const restarted = await createDesk(set.deps);
    await restarted.sweep();
    await restarted.settled();
    expect(await scan(place.hold.dir)).toEqual([]);
    expect(await place.keeper.read(unfinished)).toBeUndefined();
    expect(await place.keeper.read(finished)).toMatchObject({ contentType: "image/jpeg" });
    await restarted.close();
  });
});

describe("what the desk remembers survives a restart and a second desk", () => {
  it("refuses a used ticket after a restart and at a second desk, until the claim expires", async () => {
    const { store } = await folderStore();
    const set = await recordedDeps("clear");
    const ticket = await set.worldTicket({ kind: "photo", mode: "invited" });
    const book = (used: ReturnType<typeof groveUsedTokens>) =>
      createTicketBook({ worldKey: set.worldKey, deskKey: set.deskKey, used });
    await expect(book(groveUsedTokens(store)).verifyIntake(ticket)).resolves.toMatchObject({
      kind: "photo",
    });
    // A restarted desk and a second desk on the same store both refuse it.
    await expect(book(groveUsedTokens(store)).verifyIntake(ticket)).rejects.toThrow(/used/);
    await expect(book(groveUsedTokens(store)).verifyIntake(ticket)).rejects.toThrow(/used/);
    const link = await set.worldRequest("file", randomUUID());
    await expect(
      book(groveUsedTokens(store)).verifyWorldRequest(link, "file"),
    ).resolves.toBeDefined();
    await expect(book(groveUsedTokens(store)).verifyWorldRequest(link, "file")).rejects.toThrow(
      /used/,
    );

    // Claims go once their tokens have expired, by a sweep that keeps no removal journal.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 3_600_000);
      await groveUsedTokens(store).sweep(Date.now());
    } finally {
      vi.useRealTimers();
    }
    expect(await scan((store.uri as string).replace(/^folder:\/\//, ""))).toEqual([]);
  });

  it("reads the newest desk's ledger, never a closed desk's late save", async () => {
    const { store } = await folderStore();
    const state = (passed: number) => ({
      ...emptyLedgerState(),
      counts: { held: passed, passed, matched: 0, refused: {} },
    });
    const first = groveLedger(store);
    expect(await first.load()).toBeUndefined();
    await first.save(state(1));
    const second = groveLedger(store);
    expect(await second.load()).toEqual(state(1));
    await second.save(state(2));
    // The first desk's save after the second desk took over is refused, and it stays refused.
    await expect(first.save(state(99))).rejects.toThrow(LedgerFenced);
    await expect(first.save(state(100))).rejects.toThrow(LedgerFenced);
    expect(await groveLedger(store).load()).toEqual(state(2));
  });

  it("keeps one snapshot of the ledger: each save erases the one it replaces, blob and all", async () => {
    const { store, dir } = await folderStore();
    const ledger = groveLedger(store);
    await ledger.load();
    const state = (passed: number) => ({
      ...emptyLedgerState(),
      counts: { held: passed, passed, matched: 0, refused: {} },
    });
    await ledger.save(state(1));
    const once = (await scan(dir)).length;
    for (const passed of [2, 3, 4]) await ledger.save(state(passed));
    expect((await scan(dir)).length).toBe(once);
  });

  it("a fenced desk's save between the successor's listing and its read leaves the successor the reservation", async () => {
    const { store, dir } = await folderStore();
    const spent = (spentMicrousd: number, held: number) => ({
      ...emptyLedgerState(),
      counts: { held, passed: 0, matched: 0, refused: {} },
      spentMicrousd,
    });
    const first = groveLedger(store);
    await first.load();
    await first.save(spent(800, 1));
    let late: Promise<unknown> | undefined;
    const successorStore = (
      await folderStore([], new Set(), dir, async () => {
        late ??= first.save(spent(800, 2)).catch((error: unknown) => error);
        await late;
      })
    ).store;
    expect((await groveLedger(successorStore).load())?.spentMicrousd).toBe(800);
    expect(await late).toBeInstanceOf(LedgerFenced);
  });

  it("a failed cleanup is finished by the next save: one snapshot is left, blob included", async () => {
    const failDelete = new Set<string>();
    const { store, dir } = await folderStore([], failDelete);
    const ledger = groveLedger(store);
    await ledger.load();
    const state = (passed: number) => ({
      ...emptyLedgerState(),
      counts: { held: passed, passed, matched: 0, refused: {} },
    });
    await ledger.save(state(1));
    const once = (await scan(dir)).length;
    const firstHash = (await openFiles(store).latest("desk/ledger/000000000001"))?.hash ?? "";
    failDelete.add(firstHash);
    await ledger.save(state(2));
    expect(failDelete.size).toBe(0);
    await ledger.save(state(3));
    expect(await store.has(firstHash)).toBe(false);
    expect((await scan(dir)).length).toBe(once);
  });

  it("a desk started while another runs fences it off: one budget is never spent twice", async () => {
    const { store } = await folderStore();
    const desks = [];
    let set!: Awaited<ReturnType<typeof recordedDeps>>;
    for (let n = 0; n < 2; n += 1) {
      set = await recordedDeps("clear", { ledger: groveLedger(store), budgetMicrousd: 800 });
      desks.push({ desk: await createDesk(set.deps), set });
    }
    const [first, second] = desks;
    if (first === undefined || second === undefined) throw new Error("two desks");
    // The first desk may no longer spend: its reservation can't be saved, so nothing is sent.
    expect(
      await first.desk.intake(
        await first.set.worldTicket({ kind: "sound", mode: "invited" }),
        sound.slice(),
      ),
    ).toMatchObject({ category: "check-failed" });
    expect(first.set.calls).not.toContain("transcriber");
    await second.desk.intake(
      await second.set.worldTicket({ kind: "sound", mode: "invited" }),
      sound.slice(),
    );
    expect(second.set.calls.filter((call) => call === "transcriber")).toHaveLength(1);
    await second.desk.close();
    expect((await groveLedger(store).load())?.spentMicrousd).toBe(800);
  });

  it("a paid call's whole reservation is saved before the call goes out", async () => {
    const { store } = await folderStore();
    let sent!: () => void;
    const dispatched = new Promise<void>((resolve) => (sent = resolve));
    const set = await recordedDeps("clear", {
      ledger: groveLedger(store),
      budgetMicrousd: 5_000,
      transcriber: {
        maxCostMicrousd: () => 800,
        transcribe: () => (sent(), new Promise(() => undefined)),
      },
    });
    const desk = await createDesk(set.deps);
    void desk.intake(await set.worldTicket({ kind: "sound", mode: "invited" }), sound.slice());
    await dispatched;
    // The desk stops here, before the call settles: a desk started now finds the reservation spent.
    expect((await groveLedger(store).load())?.spentMicrousd).toBe(800);
  });
});

describe("what the review found the store can leave behind", () => {
  it("an erase of the held place whose answer was lost, after a finish copied and stopped, never makes a kept item", async () => {
    const place = await stores();
    const id = randomUUID();
    await place.keeper.keep(id, "sound", sound);
    // A finish copied the file and stopped before deciding.
    await openFiles(place.kept.store).put(sound, { name: `items/${id}`, contentType: "audio/mp4" });
    // The sweep's erase removed the hold token, and its answer was lost; it tries again.
    const token = createHash("sha256")
      .update(`clockgrove media-desk hold token ${id}\n`)
      .digest("hex");
    await place.kept.store.removeIf?.(token, { notWrittenAfter: Number.MAX_SAFE_INTEGER });
    await place.keeper.eraseHeld(id);
    expect(await place.keeper.read(id)).toBeUndefined();
    expect(await place.scanItems()).toEqual([]);
  });

  it("a blob delete that fails once is finished by the next erase, even from a restarted desk", async () => {
    const failDelete = new Set<string>();
    const place = await stores({ failDelete });
    const id = randomUUID();
    await place.keeper.keep(id, "sound", sound);
    await place.keeper.finish(id);
    const entry = await openFiles(place.kept.store).latest(`items/${id}`);
    failDelete.add(entry?.hash ?? "");
    await place.keeper.erase(id).catch(() => undefined);
    // A restarted desk's keeper erases again.
    await groveKeeper({ hold: place.hold.store, kept: place.kept.store }).erase(id);
    expect(failDelete.size).toBe(0);
    expect(await place.scanItems()).toEqual([]);
  });

  it("the kept store's tidy erases what a write left there unfinished or without its name", async () => {
    const place = await stores();
    const finished = randomUUID();
    await place.keeper.keep(finished, "photo", sound);
    await place.keeper.finish(finished);
    const before = (await scan(place.kept.dir)).length;
    // A copy no finish decided on, and bytes whose name was never written.
    await openFiles(place.kept.store).put(sound.slice(0, 4_000), { name: `items/${randomUUID()}` });
    await place.kept.store.put(sound.slice(0, 5_000));
    expect((await scan(place.kept.dir)).length).toBeGreaterThan(before);
    await place.keeper.tidy?.(0);
    expect((await scan(place.kept.dir)).length).toBe(before);
    expect(await place.keeper.read(finished)).toMatchObject({ contentType: "image/jpeg" });
  });

  it("two identical uploads get different blobs, and erasing one while the other finishes leaves the other whole", async () => {
    const keptGates: Gate[] = [];
    const place = await stores({ kept: keptGates });
    const set = await recordedDeps("clear", {
      keeper: place.keeper,
      ledger: groveLedger(place.books.store),
      sweepEveryMs: 0,
    });
    const desk = await createDesk(set.deps);
    const send = async () =>
      desk.intake(await set.worldTicket({ kind: "sound", mode: "invited" }), sound.slice());
    const first = await send();
    if (!("status" in first)) throw new Error("the recording passes");
    const hashOf = async (id: string) =>
      (await openFiles(place.kept.store).latest(`items/${id}`))?.hash ?? "";
    const firstHash = await hashOf(first.item);
    // The second copy's bytes are written; its name isn't yet when the first is erased.
    const naming = gate((key) => key.startsWith("names/items/"), true);
    keptGates.push(naming);
    const finishing = send();
    await naming.waiting;
    expect(await desk.erase(await set.worldRequest("erase", first.item))).toBe(true);
    naming.open();
    const second = await finishing;
    if (!("status" in second)) throw new Error("the second recording passes");
    const secondHash = await hashOf(second.item);
    expect(secondHash).not.toBe("");
    expect(secondHash).not.toBe(firstHash);
    expect(await place.kept.store.has(secondHash)).toBe(true);
    await desk.erase(await set.worldRequest("erase", second.item));
    await desk.close();
    expect(await place.scanItems()).toEqual([]);
  });

  it("a kept entry published between the erase's scan and its removal, with a failed blob delete, leaves nothing after a restarted desk's erase", async () => {
    const id = randomUUID();
    const failDelete = new Set<string>();
    // The finish's kept entry lands when the test says, and the finish never hears back.
    const naming = gate((key) => key.startsWith(`names/items/${id}/`));
    // The erase stops once it has scanned both places, before it removes anything.
    const recording = gate((key) => key.includes(`erasing/${id}`), true);
    const place = await stores({ kept: [naming, recording], failDelete });
    await place.keeper.keep(id, "sound", sound);
    const held = await openFiles(place.hold.store).latest(`held/${id}`);
    void place.keeper.finish(id);
    await naming.waiting;
    const erasing = place.keeper.erase(id).catch(() => undefined);
    await recording.waiting;
    naming.open();
    await naming.landed;
    failDelete.add(held?.hash ?? "");
    recording.open();
    await erasing;
    await groveKeeper({ hold: place.hold.store, kept: place.kept.store }).erase(id);
    expect(failDelete.size).toBe(0);
    expect(await place.scanItems()).toEqual([]);
  });

  it("refuses holding and kept places that are one place or one inside the other", async () => {
    const dir = await mkdtemp(join(tmpdir(), "media-desk-overlap-"));
    const outer = await folderStore([], new Set(), dir);
    const sameWithSlash = await folderStore([], new Set(), `${dir}/`);
    const inner = await folderStore([], new Set(), join(dir, "kept"));
    expect(() => groveKeeper({ hold: outer.store, kept: sameWithSlash.store })).toThrow(
      "must be different stores",
    );
    expect(() => groveKeeper({ hold: outer.store, kept: inner.store })).toThrow(
      "must be different stores",
    );
  });

  it("a claim decided after its token expired is refused, though it is alone", async () => {
    const { store } = await folderStore();
    const used = groveUsedTokens(store);
    const nowS = Math.floor(Date.now() / 1000);
    // Admitted while the token was live; the earlier claim was swept once it expired.
    expect(await used.claim("late-token", nowS - 1, (nowS - 2) * 1000)).toBe(false);
  });

  it("a store that fails or stalls while claiming a ticket gets the sender a plain refusal", async () => {
    const plain = await recordedDeps("clear");
    for (const [claim, category] of [
      [async () => Promise.reject(new Error("The bucket is out")), "check-failed"],
      [() => new Promise<boolean>(() => undefined), "timeout"],
    ] as const) {
      const tickets = createTicketBook({
        worldKey: plain.worldKey,
        deskKey: plain.deskKey,
        used: { claim },
      });
      const desk = await createDesk({ ...plain.deps, tickets, deadlineMs: 200 });
      const ticket = await plain.worldTicket({ kind: "sound", mode: "invited" });
      expect(await desk.intake(ticket, sound.slice())).toMatchObject({ category });
      await desk.close();
    }
  });
});

describe("what the third review found a failed step can leave behind", () => {
  it("an erase sweeps a blob whose only marker lost its entry when the name write failed", async () => {
    const id = randomUUID();
    const failRecord: RecordFault[] = [
      { op: "put", match: (key) => key.startsWith(`names/items/${id}/`) },
    ];
    const place = await stores({ failRecord });
    await place.keeper.keep(id, "sound", sound);
    await expect(place.keeper.finish(id)).rejects.toThrow();
    expect(failRecord).toEqual([]);
    await place.keeper.erase(id);
    expect(await place.scanItems()).toEqual([]);
  });

  it("a displaced desk's snapshot written after its successor tidied goes at the successor's next save", async () => {
    const { store } = await folderStore();
    const state = (passed: number) => ({
      ...emptyLedgerState(),
      counts: { held: passed, passed, matched: 0, refused: {} },
    });
    const first = groveLedger(store);
    await first.load();
    await first.save(state(1));
    const second = groveLedger(store);
    await second.load();
    await second.save(state(2));
    // The displaced desk writes its snapshot, then sees the later claim.
    await expect(first.save(state(99))).rejects.toThrow(LedgerFenced);
    await second.save(state(3));
    expect(await collectAll(openFiles(store).find({ prefix: "desk/ledger/000000000001" }))).toEqual(
      [],
    );
    expect(await groveLedger(store).load()).toEqual(state(3));
  });

  it("a snapshot removal whose journal outlived its name is finished, even by a restarted desk", async () => {
    const failRecord: RecordFault[] = [];
    const { store, dir } = await folderStore([], new Set(), undefined, undefined, failRecord);
    const state = (passed: number) => ({
      ...emptyLedgerState(),
      counts: { held: passed, passed, matched: 0, refused: {} },
    });
    const ledger = groveLedger(store);
    await ledger.load();
    await ledger.save(state(1));
    const once = (await scan(dir)).length;
    failRecord.push({
      op: "remove",
      match: (key) => key.startsWith("removing/names/desk/ledger/"),
    });
    await ledger.save(state(2));
    expect(failRecord).toEqual([]);
    // GroveStore removed the name before its journal, so no listing of names leads to it.
    expect((await scan(dir)).length).toBe(once + 1);
    const restarted = groveLedger(store);
    expect(await restarted.load()).toEqual(state(2));
    await restarted.save(state(3));
    expect((await scan(dir)).length).toBe(once);
  });
});

async function collectAll<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
}
