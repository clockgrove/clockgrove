import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBlobStore } from "@clockgrove/grovestore";
import { REFUSAL_REASONS } from "@clockgrove/media-factory/refusals.js";
import { decodeJwt } from "jose";
import { describe, expect, it, vi } from "vitest";
import { memoryAnswers } from "../src/answers.js";
import { createDesk } from "../src/desk.js";
import { groveAnswers } from "../src/keep.js";
import { fixture, startDesk } from "./recorded.js";

const sound = fixture("voice-memo.m4a");

describe("the desk takes a file only from its world and keeps its answer for it", () => {
  it("opens its intake only to the world's own intake request, and has no page or other way in", async () => {
    const desk = await startDesk("clear");
    const id = randomUUID();
    const post = (path: string, token: string) =>
      fetch(`${desk.url}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: sound.slice(),
      });
    // A player's app holds a media pass; the rest never leave the world. None carries a file in.
    for (const token of [
      await desk.worldPass("picture voice"),
      await desk.answerRequest(id),
      await desk.worldRequest("file", id),
      await desk.worldRequest("asset", id),
      await desk.worldTicket({ kind: "sound", mode: "invited", forged: true }),
    ])
      expect((await post("/intake", token)).status).toBe(401);
    for (const path of ["/upload", "/upload/page.js", "/upload/say.js", "/upload/page.css"])
      expect((await fetch(`${desk.url}${path}`)).status).toBe(404);
    const request = await desk.worldTicket({ kind: "sound", mode: "invited" });
    expect((await post("/upload/intake", request)).status).toBe(404);
    expect(desk.calls).toEqual([]);
    // It was not spent by the routes that are gone.
    expect((await post("/intake", request)).status).toBe(200);
    await desk.close();
  });

  it("keeps each answer for its own world and player, and takes a request once", async () => {
    const desk = await startDesk("clear");
    const upload = (ticket: string, bytes: Uint8Array) =>
      fetch(`${desk.url}/intake`, {
        method: "POST",
        headers: { authorization: `Bearer ${ticket}` },
        body: bytes.slice(),
      });
    const answer = async (request: string) => {
      const response = await fetch(`${desk.url}/intake/answer`, {
        method: "POST",
        headers: { authorization: `Bearer ${request}` },
      });
      return { status: response.status, body: await response.json() };
    };
    const ticket = await desk.worldTicket({ kind: "sound", mode: "invited" });
    const jti = decodeJwt(ticket).jti as string;
    const before = await answer(await desk.answerRequest(jti));
    const { item } = before.body as { item: string };
    expect(before).toEqual({ status: 200, body: { status: "waiting", item } });

    const passed = await upload(ticket, sound);
    expect(passed.status).toBe(200);
    const { receipt, ...sent } = (await passed.json()) as { receipt: string; item: string };
    // The world knew the item's id from its request alone, before anything was sent.
    expect(sent.item).toBe(item);
    expect(await answer(await desk.answerRequest(jti))).toEqual({
      status: 200,
      body: { status: "passed", item, receipt },
    });
    // Another player of the world learns nothing of it; a request the world didn't sign is refused.
    const { body: another } = await answer(await desk.answerRequest(jti, "player-8"));
    expect(another).toEqual({ status: "waiting", item: expect.not.stringMatching(item) });
    expect(await answer(await desk.answerRequest(jti, undefined, true))).toEqual({
      status: 401,
      body: { error: "invalid-request" },
    });
    // Once used, the request is refused, and the answer kept stays the pass.
    expect((await upload(ticket, sound)).status).toBe(401);
    expect((await answer(await desk.answerRequest(jti))).body).toEqual({
      status: "passed",
      item,
      receipt,
    });

    // Erasing the item erases its kept answer too, whose receipt holds the words.
    const erase = async (id: string) =>
      (
        await fetch(`${desk.url}/erase`, {
          method: "POST",
          headers: { authorization: `Bearer ${await desk.worldRequest("erase", id)}` },
        })
      ).json();
    expect(await erase(item)).toEqual({ erased: true });
    expect((await answer(await desk.answerRequest(jti))).body).toEqual({ status: "waiting", item });

    const other = await desk.worldTicket({ kind: "sound", mode: "invited" });
    expect((await upload(other, new Uint8Array(64))).status).toBe(415);
    expect((await answer(await desk.answerRequest(decodeJwt(other).jti as string))).body).toEqual({
      item: expect.any(String),
      status: "refused",
      category: "unsupported-type",
      reason: REFUSAL_REASONS["unsupported-type"],
    });
    await desk.close();
  });

  it("keeps an author's filter refusal for the world, with that filter's category", async () => {
    const desk = await startDesk("clear", {
      transcriber: {
        maxCostMicrousd: () => 800,
        transcribe: async () => ({ text: "Drat, the bell rang late again.", costMicrousd: 800 }),
      },
    });
    const ticket = await desk.worldTicket({
      kind: "sound",
      mode: "invited",
      filters: { violence: false, hate: false, words: ["drat"] },
    });
    const response = await fetch(`${desk.url}/intake`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
      body: sound.slice(),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ category: "bad-language" });
    const read = await fetch(`${desk.url}/intake/answer`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await desk.answerRequest(decodeJwt(ticket).jti as string)}`,
      },
    });
    expect(await read.json()).toEqual({
      item: expect.any(String),
      status: "refused",
      category: "bad-language",
      reason: REFUSAL_REASONS["bad-language"],
    });
    await desk.close();
  });

  it("erases a file whose pass it could not keep for the world, and says so", async () => {
    const kept = memoryAnswers();
    const desk = await startDesk("clear", {
      answers: {
        async record(answer, untilMs) {
          if (answer.status === "passed") throw new Error("the store is out");
          await kept.record(answer, untilMs);
        },
        finish: kept.finish,
        read: (item, atMs) => kept.read(item, atMs),
        erase: (item) => kept.erase(item),
      },
    });
    const ticket = await desk.worldTicket({ kind: "sound", mode: "invited" });
    const response = await fetch(`${desk.url}/intake`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
      body: sound.slice(),
    });
    expect(response.status).toBe(503);
    const request = await desk.answerRequest(decodeJwt(ticket).jti as string);
    expect(await desk.desk.answer(request)).toMatchObject({
      status: "refused",
      category: "check-failed",
    });
    expect(desk.desk.counts()).toMatchObject({ passed: 0, refused: { "check-failed": 1 } });
    await desk.close();
  });

  it("never gives the receipt of a pass whose answer was kept only after the deadline", async () => {
    const kept = memoryAnswers();
    const late = Promise.withResolvers<void>();
    let writing = false;
    const desk = await startDesk("clear", {
      deadlineMs: 1_500,
      eraseRetryMs: 5,
      answers: {
        async record(answer, untilMs) {
          if (answer.status === "passed") {
            writing = true;
            await late.promise;
          }
          await kept.record(answer, untilMs);
        },
        finish: kept.finish,
        read: (item, atMs) => kept.read(item, atMs),
        erase: (item) => kept.erase(item),
      },
    });
    const ticket = await desk.worldTicket({ kind: "sound", mode: "invited" });
    const sending = desk.desk.intake(ticket, sound.slice());
    const answer = async () =>
      desk.desk.answer(await desk.answerRequest(decodeJwt(ticket).jti as string));
    await vi.waitFor(() => expect(writing).toBe(true), 5_000);
    expect(await answer()).toMatchObject({ status: "waiting" });
    expect(await sending).toMatchObject({ error: "media-refused", category: "timeout" });
    const refused = { status: "refused", category: "timeout", reason: REFUSAL_REASONS.timeout };
    const { item } = (await answer())!;
    expect(await answer()).toEqual({ item, ...refused });
    // The write the deadline left behind lands now, with its receipt: the store ends without it.
    late.resolve();
    await desk.desk.settled();
    expect(await kept.read(item, Date.now())).toEqual({ item, ...refused });
    expect(await answer()).toEqual({ item, ...refused });
    expect(desk.items.size).toBe(0);
    await desk.close();
  });

  /** A desk whose pass is kept only once `late` is resolved, after its deadline, over `kept`. */
  async function lateDesk(
    kept: ReturnType<typeof memoryAnswers>,
    over: Partial<ReturnType<typeof memoryAnswers>> = {},
  ) {
    const late = Promise.withResolvers<void>();
    const desk = await startDesk("clear", {
      deadlineMs: 1_500,
      eraseRetryMs: 5,
      answers: {
        ...kept,
        async record(answer, untilMs) {
          if (answer.status === "passed") await late.promise;
          await kept.record(answer, untilMs);
        },
        ...over,
      },
    });
    const ticket = await desk.worldTicket({ kind: "sound", mode: "invited" });
    const answer = async () =>
      desk.desk.answer(await desk.answerRequest(decodeJwt(ticket).jti as string));
    expect(await desk.desk.intake(ticket, sound.slice())).toMatchObject({ category: "timeout" });
    return { desk: { ...desk, jti: decodeJwt(ticket).jti as string }, late, answer };
  }
  const timedOut = { status: "refused", category: "timeout", reason: REFUSAL_REASONS.timeout };

  it("never gives a pass that a read already under way saw before its correction finished", async () => {
    const kept = memoryAnswers();
    const held = Promise.withResolvers<void>();
    let sawPass = false;
    const { desk, late, answer } = await lateDesk(kept, {
      async read(item, atMs) {
        const found = await kept.read(item, atMs);
        if (found?.status === "passed") {
          sawPass = true;
          await held.promise;
        }
        return found;
      },
      // Leaves the late pass in the store until a read has it.
      async erase(item) {
        await vi.waitFor(() => expect(sawPass).toBe(true), 5_000);
        await kept.erase(item);
      },
    });
    late.resolve();
    // The read that saw the pass is among these, still under way when the correction finishes.
    const reads: ReturnType<typeof answer>[] = [];
    await vi.waitFor(() => {
      reads.push(answer());
      expect(sawPass).toBe(true);
    }, 5_000);
    await desk.desk.settled();
    held.resolve();
    for (const read of await Promise.all(reads)) expect(read).toMatchObject(timedOut);
    expect(await answer()).toMatchObject(timedOut);
    await desk.close();
  });

  it("never gives a pass that landed after its deadline from another desk on the store", async () => {
    const store = await openBlobStore(`file://${await mkdtemp(join(tmpdir(), "answers-"))}`);
    const kept = groveAnswers(store);
    const paused = Promise.withResolvers<void>();
    let landed = false;
    const { desk, late, answer } = await lateDesk(kept, {
      async erase(item) {
        landed = true;
        await paused.promise;
        await kept.erase(item);
      },
    });
    const { item } = (await answer())!;
    late.resolve();
    await vi.waitFor(() => expect(landed).toBe(true), 5_000);
    // The late pass is in the store, and the desk that took it back has not corrected it yet.
    expect(await kept.read(item, Date.now())).toMatchObject({ status: "passed" });
    expect(await answer()).toMatchObject(timedOut);
    const fresh = await createDesk({ ...desk.deps, answers: groveAnswers(store) });
    const read = async (jti: string) => fresh.answer(await desk.answerRequest(jti));
    expect(await read(desk.jti)).toEqual({ item, status: "waiting" });
    paused.resolve();
    await desk.desk.settled();
    expect(await read(desk.jti)).toEqual({ item, ...timedOut });
    await fresh.close();
    await desk.close();
  });

  it("gives a pass kept in time from another desk once the store took that it is finished", async () => {
    const store = await openBlobStore(`file://${await mkdtemp(join(tmpdir(), "answers-"))}`);
    const kept = groveAnswers(store);
    let tries = 0;
    const desk = await startDesk("clear", {
      eraseRetryMs: 5,
      answers: {
        ...kept,
        async finish(item, untilMs) {
          tries += 1;
          if (tries === 1) throw new Error("the store is out");
          await kept.finish(item, untilMs);
        },
      },
    });
    const ticket = await desk.worldTicket({ kind: "sound", mode: "invited" });
    const passed = await desk.desk.intake(ticket, sound.slice());
    expect(passed).toMatchObject({ status: "passed" });
    await desk.desk.settled();
    const fresh = await createDesk({ ...desk.deps, answers: groveAnswers(store) });
    const { item, receipt } = passed as { item: string; receipt: string };
    expect(await fresh.answer(await desk.answerRequest(decodeJwt(ticket).jti as string))).toEqual({
      item,
      status: "passed",
      receipt,
    });
    await fresh.close();
    await desk.close();
  });

  it("keeps the refusal of a pass taken back though the store erases slower than the deadline", async () => {
    const kept = memoryAnswers();
    const slow = Promise.withResolvers<void>();
    let erases = 0;
    const { desk, late, answer } = await lateDesk(kept, {
      async erase(item) {
        erases += 1;
        if (erases === 1) await slow.promise;
        await kept.erase(item);
      },
    });
    late.resolve();
    await vi.waitFor(() => expect(erases).toBe(1), 5_000);
    // Longer than the desk's own deadline: an erase given up on would be tried again by now.
    await new Promise((resolve) => setTimeout(resolve, 1_800));
    expect(await answer()).toMatchObject(timedOut);
    slow.resolve();
    await desk.desk.settled();
    const { item } = (await answer())!;
    expect(await answer()).toEqual({ item, ...timedOut });
    expect(await kept.read(item, Date.now())).toEqual({ item, ...timedOut });
    await desk.close();
  });

  it("keeps answers in the owner's store across restarts until they expire or are erased", async () => {
    const folder = await mkdtemp(join(tmpdir(), "answers-"));
    const store = await openBlobStore(`file://${folder}`);
    const item = randomUUID();
    const answer = { item, status: "passed", receipt: "PLANTED-RECEIPT" } as const;
    const until = Date.now() + 60_000;
    await groveAnswers(store).record(answer, until);
    expect(await groveAnswers(store).read(item, Date.now())).toEqual({
      ...answer,
      unfinished: true,
    });
    await groveAnswers(store).finish(item, until);
    expect(await groveAnswers(store).read(item, Date.now())).toEqual(answer);
    expect(await groveAnswers(store).read(randomUUID(), Date.now())).toBeUndefined();
    expect(await groveAnswers(store).read(item, until)).toBeUndefined();

    const holding = async (text = "PLANTED-RECEIPT") => {
      const files = await readdir(folder, { recursive: true, withFileTypes: true });
      const bytes = await Promise.all(
        files
          .filter((file) => file.isFile())
          .map((file) => readFile(join(file.parentPath, file.name))),
      );
      return bytes.filter((found) => found.includes(text)).length;
    };
    expect(await holding()).toBe(1);
    // An erase that failed once its bytes were gone is done again, and one of nothing is no failure.
    vi.spyOn(store, "has").mockRejectedValueOnce(new Error("the store is out"));
    await expect(groveAnswers(store).erase(item)).rejects.toThrow("the store is out");
    for (const _ of [1, 2]) await groveAnswers(store).erase(item);
    expect(await holding()).toBe(0);
    expect(await holding(`finished ${item}`)).toBe(0);
    expect(await groveAnswers(store).read(item, Date.now())).toBeUndefined();
  });
});
