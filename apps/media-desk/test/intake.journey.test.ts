import { request as httpRequest } from "node:http";
import { noKnownImageMatcher } from "@clockgrove/media-factory/adapters/none.js";
import { REFUSAL_REASONS, type RefusalCategory } from "@clockgrove/media-factory/refusals.js";
import { exportJWK, generateKeyPair, importJWK, jwtVerify, SignJWT } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createDesk } from "../src/desk.js";
import { createDeskServer } from "../src/server.js";
import { createTicketBook, memoryUsedTokens } from "../src/tickets.js";
import {
  fixture,
  memoryKeeper,
  recordedDeps,
  smallPhoto,
  startDesk,
  withEdits,
} from "./recorded.js";

const DESCRIBED = "A red bicycle leans against a stone wall beside a pot of yellow flowers.";
const TRANSCRIBED = "Meet me by the old mill when the bell rings.";
const refused = (category: RefusalCategory, appeal = true) => ({
  error: "media-refused",
  category,
  reason: REFUSAL_REASONS[category],
  ...(appeal ? { appealToken: expect.any(String) } : {}),
});
// A close the test doesn't wait for: a stalled or failed last save is what it exercises.
const noop = () => undefined;
let photo: Uint8Array;
const sound = fixture("voice-memo.m4a");
beforeAll(async () => {
  photo = await smallPhoto();
});

describe("the desk takes a file only with a world ticket and drops it when a check can't pass", () => {
  it("refuses a missing, forged or reused ticket before any adapter sees the file", async () => {
    const desk = await startDesk("clear");
    const post = (headers: Record<string, string>) =>
      fetch(`${desk.url}/intake`, { method: "POST", headers, body: sound.slice() });
    const forged = await desk.worldTicket({ kind: "sound", mode: "open", forged: true });
    for (const headers of [{}, { authorization: `Bearer ${forged}` }]) {
      const response = await post(headers);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual(refused("ticket", false));
    }
    expect(desk.calls).toEqual([]);
    const ticket = await desk.worldTicket({ kind: "sound", mode: "open" });
    expect((await post({ authorization: `Bearer ${ticket}` })).status).toBe(200);
    expect(desk.calls).toEqual(["transcriber", "decider", "keeper"]);
    const reused = await post({ authorization: `Bearer ${ticket}` });
    expect(reused.status).toBe(401);
    expect(await reused.json()).toEqual(refused("ticket", false));
    expect(desk.calls).toEqual(["transcriber", "decider", "keeper"]);
    expect(desk.desk.counts().held).toBe(1);
    await desk.close();
  });

  it("passes the iPhone photo and the voice memo with words and a desk-signed receipt", async () => {
    const desk = await startDesk("clear");
    const deskKey = await importJWK(desk.tickets.deskPublicKey, "EdDSA");
    for (const [kind, bytes, words] of [
      ["photo", fixture("heic-iphone7.heic"), DESCRIBED],
      ["sound", sound, TRANSCRIBED],
    ] as const) {
      const { status, body } = await desk.send(kind, "invited", bytes);
      expect(status).toBe(200);
      expect(body).toEqual({
        status: "passed",
        item: expect.any(String),
        kind,
        keep: "file",
        words,
        receipt: expect.any(String),
      });
      const { payload } = await jwtVerify(String(body.receipt), deskKey, {
        issuer: "clockgrove-media-desk",
        audience: "wickerfold",
      });
      expect([payload.sub, payload.item, payload.kind, payload.keep, payload.words]).toEqual([
        "player-7",
        body.item,
        kind,
        "file",
        words,
      ]);
      expect(desk.items.get(String(body.item))?.kind).toBe(kind);
    }
    expect(desk.calls).toEqual([
      ...["matcher", "classifier", "describer", "decider", "keeper"],
      ...["transcriber", "decider", "keeper"],
    ]);
    expect(desk.desk.heldCount()).toBe(0);
    await desk.close();
  });

  it("deletes the file and names only the category when a check fails or runs out of time", async () => {
    const failing = await startDesk("clear", {
      classifier: {
        maxCostMicrousd: () => 0,
        classify: async () => Promise.reject(new Error("provider down")),
      },
    });
    const silent = await startDesk("clear", {
      classifier: { maxCostMicrousd: () => 0, classify: () => new Promise(() => undefined) },
      deadlineMs: 300,
    });
    for (const [desk, status, category] of [
      [failing, 503, "check-failed"],
      [silent, 504, "timeout"],
    ] as const) {
      const answer = await desk.send("photo", "open", photo);
      expect(answer).toEqual({ status, body: refused(category) });
      expect(desk.desk.heldCount()).toBe(0);
      expect(desk.calls).toEqual(["matcher"]);
      expect(desk.items.size).toBe(0);
      await desk.close();
    }
  });

  it("asks the matcher first and stops everything on a match: no copy, no words, no appeal", async () => {
    const desk = await startDesk("match");
    const answer = await desk.send("photo", "invited", photo);
    expect(answer).toEqual({ status: 422, body: refused("not-accepted", false) });
    expect(desk.calls).toEqual(["matcher"]);
    expect(desk.reports).toEqual([{ world: "wickerfold", at: expect.any(String) }]);
    expect(Object.keys(desk.reports[0] as object)).toEqual(["world", "at"]);
    expect(desk.desk.counts()).toMatchObject({ held: 1, matched: 1, passed: 0, refused: {} });
    expect(desk.desk.heldCount()).toBe(0);
    expect(desk.items.size).toBe(0);
    await desk.close();
  });

  it("connected matcher takes precedence over the opt-in", async () => {
    const matched = await startDesk("match", { allowUnmatchedPhotos: true });
    expect((await matched.send("photo", "open", photo)).body).toEqual(
      refused("not-accepted", false),
    );
    expect(matched.calls).toEqual(["matcher"]);
    await matched.close();

    const failed = await startDesk("clear", {
      allowUnmatchedPhotos: true,
      matcher: {
        ready: true,
        maxCostMicrousd: () => 0,
        match: async () => {
          throw new Error("no answer");
        },
        report: async () => undefined,
      },
    });
    expect((await failed.send("photo", "open", photo)).body).toMatchObject({
      category: "check-failed",
    });
    expect(failed.calls).toEqual([]);
    await failed.close();
  });

  it("unmatched refusals carry no appeal, including sexual content and failed storage", async () => {
    const options = { matcher: noKnownImageMatcher, allowUnmatchedPhotos: true };
    const sexual = await startDesk("sexual-content", options);
    expect((await sexual.send("photo", "open", photo)).body).toEqual(
      refused("sexual-content", false),
    );
    expect(sexual.calls).toEqual(["classifier"]);
    await sexual.close();

    const failed = await startDesk("clear", {
      ...options,
      keeper: {
        ...memoryKeeper().keeper,
        finish: async () => {
          throw new Error("store down");
        },
      },
    });
    expect((await failed.send("photo", "open", photo)).body).toEqual(
      refused("check-failed", false),
    );
    await failed.close();
  });

  it("accepts no photo without a working matcher while recordings still pass", async () => {
    const desk = await startDesk("clear", {
      matcher: {
        maxCostMicrousd: () => 0,
        ready: false,
        match: () => Promise.reject(new Error("unavailable")),
        report: async () => undefined,
      },
    });
    expect(await desk.send("photo", "invited", photo)).toEqual({
      status: 503,
      body: refused("photos-off", false),
    });
    expect((await desk.send("sound", "invited", sound)).body.status).toBe("passed");
    expect(desk.calls).toEqual(["transcriber", "decider", "keeper"]);
    await desk.close();
  });
});

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("an admission is single-use, bounded and leaves nothing behind", () => {
  it("uses one admission once and refuses an admission the desk never gave", async () => {
    const set = await recordedDeps("clear");
    const desk = await createDesk(set.deps);
    const admitted = await desk.admit(await set.worldTicket({ kind: "sound", mode: "invited" }));
    if ("error" in admitted) throw new Error("the ticket is valid");
    expect(await desk.check(admitted, sound.slice())).toMatchObject({ status: "passed" });
    const again = sound.slice();
    expect(await desk.check(admitted, again)).toEqual(refused("ticket", false));
    expect(again.every((byte) => byte === 0)).toBe(true);
    const made = { kind: "sound" as const, signal: new AbortController().signal };
    expect(await desk.check(made, sound.slice())).toEqual(refused("ticket", false));
    expect(set.calls).toEqual(["transcriber", "decider", "keeper"]);
  });

  it("holds no more than its bound of admissions, freeing one that is released or disconnects", async () => {
    const set = await recordedDeps("clear", { maxHeld: 1 });
    const desk = await createDesk(set.deps);
    const ticket = () => set.worldTicket({ kind: "sound", mode: "invited" });
    const first = await desk.admit(await ticket());
    expect("error" in first).toBe(false);
    expect(await desk.admit(await ticket())).toEqual(refused("busy", false));
    if (!("error" in first)) desk.release(first);

    const server = createDeskServer(desk, { ownerToken: "owner-token-for-recorded-journeys" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const slow = httpRequest({
      port,
      method: "POST",
      path: "/intake",
      headers: { authorization: `Bearer ${await ticket()}`, "content-length": sound.length },
    });
    slow.on("error", () => undefined);
    slow.write(sound.subarray(0, 100));
    await later(100);
    expect(await desk.admit(await ticket())).toEqual(refused("busy", false));
    slow.destroy();
    await later(100);
    const next = await desk.admit(await ticket());
    expect("error" in next).toBe(false);
    if (!("error" in next)) desk.release(next);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("zeroes the sent bytes when it refuses before any check", async () => {
    const set = await recordedDeps("clear", {
      matcher: {
        maxCostMicrousd: () => 0,
        ready: false,
        match: async () => ({ status: "clear", costMicrousd: 0 }),
        report: async () => undefined,
      },
    });
    const desk = await createDesk(set.deps);
    const bytes = photo.slice();
    expect(
      await desk.intake(await set.worldTicket({ kind: "photo", mode: "open" }), bytes),
    ).toEqual(refused("photos-off", false));
    expect(bytes.every((byte) => byte === 0)).toBe(true);
  });

  it("erases a file kept after the deadline or when its receipt can't be signed", async () => {
    const { keeper, items } = memoryKeeper();
    const late = await recordedDeps("clear", {
      deadlineMs: 300,
      keeper: {
        ...keeper,
        keep: async (id, kind, bytes) => (await later(500), keeper.keep(id, kind, bytes)),
      },
    });
    const lateDesk = await createDesk(late.deps);
    const answer = await lateDesk.intake(
      await late.worldTicket({ kind: "sound", mode: "invited" }),
      sound.slice(),
    );
    expect(answer).toEqual(refused("timeout"));
    await later(400);
    expect(items.size).toBe(0);

    const unsigned = await recordedDeps("clear");
    const desk = await createDesk({
      ...unsigned.deps,
      tickets: { ...unsigned.tickets, signReceipt: () => Promise.reject(new Error("no key")) },
    });
    const refusedReceipt = await desk.intake(
      await unsigned.worldTicket({ kind: "sound", mode: "invited" }),
      sound.slice(),
    );
    expect(refusedReceipt).toEqual(refused("check-failed"));
    expect(unsigned.calls).toContain("keeper");
    expect(unsigned.items.size).toBe(0);
  });

  it("answers a match within the deadline when reporting never ends", async () => {
    const set = await recordedDeps("match", {
      deadlineMs: 200,
      matcher: {
        maxCostMicrousd: () => 0,
        ready: true,
        match: async () => ({ status: "match", costMicrousd: 0 }),
        report: () => new Promise(() => undefined),
      },
    });
    const desk = await createDesk(set.deps);
    const started = Date.now();
    expect(
      await desk.intake(await set.worldTicket({ kind: "photo", mode: "open" }), photo.slice()),
    ).toEqual(refused("not-accepted", false));
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(desk.counts()).toMatchObject({ matched: 1, refused: {} });
  });

  it("erases by the id it chose when a store commits and never answers", async () => {
    const { keeper, items } = memoryKeeper();
    const set = await recordedDeps("clear", {
      deadlineMs: 300,
      keeper: {
        ...keeper,
        keep: (id, kind, bytes) => (
          void keeper.keep(id, kind, bytes), new Promise(() => undefined)
        ),
      },
    });
    const desk = await createDesk(set.deps);
    const answer = await desk.intake(
      await set.worldTicket({ kind: "sound", mode: "invited" }),
      sound.slice(),
    );
    expect(answer).toEqual(refused("timeout"));
    await desk.settled();
    expect(items.size).toBe(0);
  });

  it("sweeps a write that commits after its erase was confirmed and never answers; no link meanwhile", async () => {
    let clock = Date.now();
    const { keeper, items } = memoryKeeper(() => clock);
    const set = await recordedDeps("clear", {
      deadlineMs: 300,
      sweepEveryMs: 0,
      now: () => clock,
      keeper: {
        ...keeper,
        // The write lands at 500 ms, after the desk gave up and its erase found nothing.
        keep: (id, kind, bytes) => {
          const copy = bytes.slice();
          setTimeout(() => void keeper.keep(id, kind, copy), 500);
          return new Promise(() => undefined);
        },
      },
    });
    const desk = await createDesk(set.deps);
    const answer = await desk.intake(
      await set.worldTicket({ kind: "sound", mode: "invited" }),
      sound.slice(),
    );
    expect(answer).toEqual(refused("timeout"));
    await desk.settled();
    expect(items.size).toBe(0);
    await later(400);
    const [late] = [...items.keys()];
    expect(late).toBeDefined();
    // Nothing unfinished can be sent, even on the world's word.
    expect(await desk.file(await set.worldRequest("file", String(late)))).toBe("not-found");
    // A sweep leaves what is younger than the deadline; the next one, later, erases it.
    await desk.sweep();
    await desk.settled();
    expect(items.size).toBe(1);
    clock += 1_000;
    await desk.sweep();
    await desk.settled();
    expect(items.size).toBe(0);
    void desk.close().catch(noop);
  });

  it("gives no link while the pass is being saved, and erases it when the save never finishes", async () => {
    let passed = false;
    const set = await recordedDeps("clear", {
      deadlineMs: 300,
      ledger: {
        load: async () => undefined,
        save: (state) => {
          if (state.counts.passed > 0) passed = true;
          return passed ? new Promise(() => undefined) : Promise.resolve();
        },
      },
    });
    const desk = await createDesk(set.deps);
    const answering = desk.intake(
      await set.worldTicket({ kind: "sound", mode: "invited" }),
      sound.slice(),
    );
    while (!passed) await later(10);
    const [held] = [...set.items.keys()];
    expect(set.items.get(String(held))?.finished).toBe(false);
    expect(await desk.file(await set.worldRequest("file", String(held)))).toBe("not-found");
    expect(await answering).toEqual(refused("timeout"));
    await desk.settled();
    expect(set.items.size).toBe(0);
  });

  it("refuses a recording edited in a way it can't clean with its own reason, and keeps nothing", async () => {
    const set = await recordedDeps("clear");
    const desk = await createDesk(set.deps);
    const edited = withEdits(sound, [
      [6_000, -1],
      [12_000, 24_000],
    ]);
    expect(
      await desk.intake(await set.worldTicket({ kind: "sound", mode: "invited" }), edited),
    ).toEqual(refused("edited"));
    expect(set.calls).not.toContain("keeper");
    expect(set.items.size).toBe(0);
  });

  it("keeps one ledger save running behind a stall: 50 invalid requests add no save, handler or promise", async () => {
    const saved: number[] = [];
    let thens = 0;
    let release: () => void = () => undefined;
    const set = await recordedDeps("clear", {
      ledger: {
        load: async () => undefined,
        save: (state) => {
          saved.push(state.counts.refused.ticket ?? 0);
          if (saved.length > 1) return Promise.resolve();
          // The first save stalls until released, and counts every handler put on it.
          const stalled = new Promise<void>((resolve) => (release = resolve));
          return {
            // biome-ignore lint/suspicious/noThenProperty: a thenable that counts its handlers
            then: (...handlers: Parameters<Promise<void>["then"]>) => {
              thens += 1;
              return stalled.then(...handlers);
            },
          } as Promise<void>;
        },
      },
    });
    const desk = await createDesk(set.deps);
    for (let index = 0; index < 50; index += 1)
      expect(await desk.intake("not a ticket", new Uint8Array(4))).toEqual(
        refused("ticket", false),
      );
    await later(20);
    expect(saved).toEqual([1]);
    expect(thens).toBe(1);
    release();
    await later(20);
    // The 49 requests behind the stalled save were saved once, with all 50 counted.
    expect(saved).toEqual([1, 50]);
  });

  it("answers at once and keeps erasing until the store confirms, when the rollback stalls or fails", async () => {
    const { keeper, items } = memoryKeeper();
    let tries = 0;
    const set = await recordedDeps("clear", {
      deadlineMs: 300,
      eraseRetryMs: 10,
      keeper: {
        ...keeper,
        // The first try never answers, the second fails, the third erases.
        erase: (id) =>
          (tries += 1) === 1
            ? new Promise(() => undefined)
            : tries === 2
              ? Promise.reject(new Error("store busy"))
              : keeper.erase(id),
      },
    });
    const desk = await createDesk({
      ...set.deps,
      tickets: { ...set.tickets, signReceipt: () => Promise.reject(new Error("no key")) },
    });
    const started = Date.now();
    const answer = await desk.intake(
      await set.worldTicket({ kind: "sound", mode: "invited" }),
      sound.slice(),
    );
    expect(answer).toEqual(refused("check-failed"));
    expect(Date.now() - started).toBeLessThan(250);
    expect(items.size).toBe(1);
    await desk.settled();
    expect(tries).toBeGreaterThanOrEqual(3);
    expect(items.size).toBe(0);
  });

  it("clears the bytes of a budget refusal whose ledger save fails", async () => {
    const set = await recordedDeps("clear", {
      budgetMicrousd: 0,
      ledger: { load: async () => undefined, save: () => Promise.reject(new Error("disk full")) },
    });
    const desk = await createDesk(set.deps);
    const bytes = sound.slice();
    expect(
      await desk.intake(await set.worldTicket({ kind: "sound", mode: "invited" }), bytes),
    ).toEqual(refused("budget", false));
    expect(bytes.every((byte) => byte === 0)).toBe(true);
  });

  it("answers within the deadline and keeps nothing when the ledger never saves the pass", async () => {
    const set = await recordedDeps("clear", {
      deadlineMs: 300,
      ledger: { load: async () => undefined, save: () => new Promise(() => undefined) },
    });
    const desk = await createDesk(set.deps);
    const started = Date.now();
    expect(
      await desk.intake(await set.worldTicket({ kind: "sound", mode: "invited" }), sound.slice()),
    ).toEqual(refused("timeout"));
    expect(Date.now() - started).toBeLessThan(2_000);
    await desk.settled();
    expect(set.items.size).toBe(0);
    expect(desk.counts()).toMatchObject({ passed: 0, refused: { timeout: 1 } });
  });

  it("uncounts a pass whose save fails, so the saved counts never show it", async () => {
    const saved: unknown[] = [];
    const set = await recordedDeps("clear", {
      ledger: {
        load: async () => undefined,
        save: async (state) => {
          if (state.counts.passed > 0) throw new Error("disk full");
          saved.push(state.counts);
        },
      },
    });
    const desk = await createDesk(set.deps);
    expect(
      await desk.intake(await set.worldTicket({ kind: "sound", mode: "invited" }), sound.slice()),
    ).toEqual(refused("check-failed"));
    await desk.settled();
    await later(50);
    expect(set.items.size).toBe(0);
    expect(desk.counts()).toMatchObject({ passed: 0, refused: { "check-failed": 1 } });
    expect(saved.at(-1)).toMatchObject({ passed: 0, refused: { "check-failed": 1 } });
  });

  it("gives no appeal to a photo refused before the matcher answered, even when it later matches", async () => {
    const set = await recordedDeps("clear", {
      deadlineMs: 200,
      matcher: {
        maxCostMicrousd: () => 0,
        ready: true,
        match: async () => (await later(400), { status: "match", costMicrousd: 0 }),
        report: async () => undefined,
      },
    });
    const desk = await createDesk(set.deps);
    expect(
      await desk.intake(await set.worldTicket({ kind: "photo", mode: "open" }), photo.slice()),
    ).toEqual(refused("timeout", false));
    await later(400);
    expect(desk.counts()).toMatchObject({ matched: 1 });
    expect(desk.listAppeals()).toEqual([]);
  });

  it("refuses a world-signed token replayed to a second desk that shares the used-token store", async () => {
    const world = await generateKeyPair("EdDSA", { extractable: true });
    const deskKey = await generateKeyPair("EdDSA", { extractable: true });
    const used = memoryUsedTokens();
    const book = async () =>
      createTicketBook({
        worldKey: await exportJWK(world.publicKey),
        deskKey: await exportJWK(deskKey.privateKey),
        used,
      });
    const iat = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ item: "item-1" })
      .setProtectedHeader({ alg: "EdDSA", typ: "media-file+jwt" })
      .setIssuer("wickerfold")
      .setAudience("clockgrove-media-desk")
      .setSubject("player-7")
      .setIssuedAt(iat)
      .setExpirationTime(iat + 300)
      .setJti(crypto.randomUUID())
      .sign(world.privateKey);
    await expect((await book()).verifyWorldRequest(token, "file")).resolves.toMatchObject({
      item: "item-1",
    });
    await expect((await book()).verifyWorldRequest(token, "file")).rejects.toThrow("already used");
  });

  it("never keeps a finish that commits after its rollback erase confirmed the id gone", async () => {
    const { keeper, items } = memoryKeeper();
    const set = await recordedDeps("clear", {
      deadlineMs: 300,
      keeper: {
        ...keeper,
        // The finish commits at 500 ms, after the deadline's rollback, and never answers.
        finish: (id) => {
          setTimeout(() => void keeper.finish(id).catch(() => undefined), 500);
          return new Promise(() => undefined);
        },
      },
    });
    const desk = await createDesk(set.deps);
    expect(
      await desk.intake(await set.worldTicket({ kind: "sound", mode: "invited" }), sound.slice()),
    ).toEqual(refused("timeout"));
    await desk.settled();
    const [id] = [...items.keys()];
    expect(id).toBeUndefined();
    await later(400);
    // The finish is a conditional commit: nothing was held, so nothing is kept or sendable.
    expect(items.size).toBe(0);
    void desk.close().catch(noop);
  });

  it("leaves a finished item a stale listing still shows as held, and its file is sent", async () => {
    let clock = Date.now();
    const { keeper, items } = memoryKeeper(() => clock);
    let stale: { id: string; at: number }[] = [];
    const set = await recordedDeps("clear", {
      sweepEveryMs: 0,
      now: () => clock,
      keeper: {
        ...keeper,
        keep: async (id, kind, bytes, origin) => {
          const kept = await keeper.keep(id, kind, bytes, origin);
          // The store's listing is taken while the item is still held.
          stale = (await keeper.list()).map((entry) => ({ ...entry }));
          return kept;
        },
        list: async () => stale,
      },
    });
    const desk = await createDesk(set.deps);
    const passed = await desk.intake(
      await set.worldTicket({ kind: "sound", mode: "invited" }),
      sound.slice(),
    );
    expect(passed).toMatchObject({ status: "passed" });
    const item = (passed as { item: string }).item;
    clock += 600_000;
    await desk.sweep();
    await desk.settled();
    expect(items.get(item)?.finished).toBe(true);
    expect(await desk.file(await set.worldRequest("file", item))).toMatchObject({
      contentType: "audio/mp4",
    });
    void desk.close().catch(noop);
  });

  it("leaves an id it is already erasing to that erasure, however many sweeps list it", async () => {
    let clock = Date.now();
    const { keeper } = memoryKeeper(() => clock);
    let erases = 0;
    const set = await recordedDeps("clear", {
      sweepEveryMs: 0,
      deadlineMs: 60_000,
      now: () => clock,
      keeper: {
        ...keeper,
        // An abandoned held item whose erase stalls.
        list: async () => [{ id: "abandoned", at: 0 }],
        eraseHeld: () => {
          erases += 1;
          return new Promise(() => undefined);
        },
      },
    });
    const desk = await createDesk(set.deps);
    clock += 120_000;
    for (let sweep = 0; sweep < 11; sweep += 1) await desk.sweep();
    await later(20);
    expect(erases).toBe(1);
    void desk.close().catch(noop);
  });

  it("keeps the correction of a pass whose finish failed until the ledger saves it, after an outage", async () => {
    let outage = false;
    const saved: unknown[] = [];
    const { keeper, items } = memoryKeeper();
    const set = await recordedDeps("clear", {
      eraseRetryMs: 10,
      ledger: {
        load: async () => undefined,
        save: async (state) => {
          if (outage) throw new Error("store out");
          saved.push(state.counts);
        },
      },
      keeper: {
        ...keeper,
        // The pass is saved; then the store goes out, and the finish and the next save fail.
        finish: async () => {
          outage = true;
          throw new Error("store out");
        },
      },
    });
    const desk = await createDesk(set.deps);
    expect(
      await desk.intake(await set.worldTicket({ kind: "sound", mode: "invited" }), sound.slice()),
    ).toEqual(refused("check-failed"));
    expect(saved.at(-1)).toMatchObject({ passed: 1 });
    await later(50);
    outage = false;
    await vi.waitUntil(() => (saved.at(-1) as { passed: number }).passed === 0, { timeout: 2_000 });
    expect(saved.at(-1)).toMatchObject({ passed: 0, refused: { "check-failed": 1 } });
    await desk.settled();
    expect(items.size).toBe(0);
    void desk.close().catch(noop);
  });

  it("refuses an edit list whose bytes don't match what it declares with the edited reason", async () => {
    const set = await recordedDeps("clear");
    const desk = await createDesk(set.deps);
    for (const malformed of [{ count: 1_000 }, { dropBytes: 4 }])
      expect(
        await desk.intake(
          await set.worldTicket({ kind: "sound", mode: "invited" }),
          withEdits(sound, [[12_000, 0]], malformed),
        ),
      ).toEqual(refused("edited"));
    expect(set.items.size).toBe(0);
    void desk.close().catch(noop);
  });
});
