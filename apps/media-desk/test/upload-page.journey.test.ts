import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBlobStore } from "@clockgrove/grovestore";
import { decodeJwt } from "jose";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import { describe, expect, it, vi } from "vitest";
import { grovePageAnswers } from "../src/keep.js";
import { REFUSAL_REASONS } from "../src/refusals.js";
import { answerState, describe as describePage, readTicket, say } from "../src/upload/say.js";
import { memoryPageAnswers } from "../src/upload.js";
import { fixture, startDesk } from "./recorded.js";

type Node = DefaultTreeAdapterTypes.ChildNode | DefaultTreeAdapterTypes.Document;
type Element = DefaultTreeAdapterTypes.Element;
const sound = fixture("voice-memo.m4a");

function elements(node: Node): Element[] {
  const children = "childNodes" in node ? node.childNodes : [];
  const own = "tagName" in node ? [node as Element] : [];
  const inner = "content" in node ? elements(node.content as unknown as Node) : [];
  return [...own, ...inner, ...children.flatMap((child) => elements(child))];
}
const attr = (element: Element, name: string) =>
  element.attrs.find((entry) => entry.name === name)?.value;

describe("the upload page works once for one player, says what happens and holds nothing else", () => {
  it("serves only its own files, with no tracking, for a phone, a keyboard and a screen reader", async () => {
    const desk = await startDesk("clear");
    const files: Record<string, string> = {};
    for (const path of ["/upload", "/upload/page.css", "/upload/page.js", "/upload/say.js"]) {
      const response = await fetch(`${desk.url}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toBe(
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
          "form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
      );
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("set-cookie")).toBeNull();
      files[path] = await response.text();
    }
    expect((await fetch(`${desk.url}/upload/other.js`)).status).toBe(404);
    // No outside address, tracker, frame or image anywhere in the page's files.
    for (const text of Object.values(files))
      expect(text).not.toMatch(/https?:|\/\/[a-z]|<iframe|<img/i);

    const all = elements(parse(files["/upload"] ?? ""));
    const named = (tag: string) => all.filter((element) => element.tagName === tag);
    expect(attr(named("html")[0] as Element, "lang")).toBe("en");
    expect(named("meta").map((meta) => attr(meta, "content"))).toContain(
      "width=device-width, initial-scale=1",
    );
    expect(named("h1")).toHaveLength(1);
    expect(named("h2").map((h) => (h.childNodes[0] as { value?: string }).value)).toEqual([
      "Where it goes",
      "Who will see it",
    ]);
    for (const element of all) {
      // Only native controls in their own order: no handler in markup, no jump in the tab order.
      expect(element.attrs.filter((entry) => entry.name.startsWith("on"))).toEqual([]);
      expect(Number(attr(element, "tabindex") ?? 0)).toBeLessThanOrEqual(0);
      const source = attr(element, "src") ?? attr(element, "href");
      // Relative to the page, so it works where the desk answers under a prefix (`/media-desk/`).
      if (source !== undefined) expect(source).toMatch(/^upload\/[a-z]+\.(css|js)$/);
    }
    const inputs = named("input");
    expect(inputs.map((input) => [attr(input, "type"), attr(input, "id")])).toEqual([
      ["file", "choose"],
      ["file", "make"],
    ]);
    expect(attr(inputs[1] as Element, "capture")).toBe("environment");
    for (const input of inputs)
      expect(named("label").some((label) => attr(label, "for") === attr(input, "id"))).toBe(true);
    expect(named("button").map((button) => attr(button, "type"))).toEqual(["submit"]);
    const status = all.find((element) => attr(element, "id") === "status") as Element;
    expect([attr(status, "role"), attr(status, "aria-live")]).toEqual(["status", "polite"]);
    await desk.close();
  });

  it("says where the file goes, who will see it and how its check went, in plain words", async () => {
    const desk = await startDesk("clear");
    const ticket = await desk.worldTicket({ kind: "photo", mode: "invited", keep: "file" });
    const claims = readTicket(ticket);
    expect(claims).toEqual({ kind: "photo", keep: "file", exp: decodeJwt(ticket).exp });
    expect(readTicket("not-a-ticket")).toBeUndefined();
    const photo = describePage({ kind: "photo", keep: "file" });
    expect(photo.where).toBe(
      "Your photo goes only to this world's media desk, which the world's owner runs. The desk checks it, makes a clean copy without hidden details such as where or when it was made, and keeps that copy in the owner's own storage.",
    );
    expect(photo.who).toBe(
      "You and the world's owner can see your photo. Nobody else can open it unless you bring it into the world. Then whoever finds it can open it while signed in to the world.",
    );
    expect(photo.checks).toMatch(/^To check it, the desk sends it to Amazon Rekognition \(AWS\)/);
    expect([photo.choose, photo.make, photo.accept]).toEqual([
      "Choose a photo",
      "Take a photo now",
      "image/*",
    ]);
    const words = describePage({ kind: "sound", keep: "words" });
    expect(words.where).toBe(
      "Your recording goes only to this world's media desk, which the world's owner runs. The desk checks it, writes down what is said in it, and then deletes the file. Only those words stay.",
    );
    expect(words.who).toBe(
      "You and the world's owner can read its words. Nobody else in this world can.",
    );
    expect([words.make, words.accept]).toEqual(["Record now", "audio/*"]);

    const kind = "sound";
    expect(say({ state: "checking", kind })).toBe(
      "Sent. Your recording is being checked. This can take up to a minute, so keep this page open.",
    );
    const sent = await desk.send("sound", "invited", sound);
    expect(say({ ...answerState(sent.body), kind })).toBe(
      "Passed. Your recording is ready. Go back to your app and bring it into the world.",
    );
    const refused = { error: "media-refused", category: "words", reason: REFUSAL_REASONS.words };
    expect(say({ ...answerState(refused), kind })).toBe(`Refused. ${REFUSAL_REASONS.words}`);
    expect(say({ ...answerState({ ...refused, category: "ticket" }), kind })).toBe(
      "This link has already been used or has run out, so nothing was kept. Ask your app for a new link.",
    );
    expect(say({ state: "expired", kind })).toBe(
      "This link has run out, so nothing can be sent with it. Ask your app for a new link.",
    );
    expect(say({ ...answerState(undefined), kind })).toBe(
      "The desk didn't answer. Ask your app whether your recording is ready, and if it isn't, ask for a new link.",
    );
    await desk.close();
  });

  it("keeps a page upload's answer for its own world and player, and the link works once", async () => {
    const desk = await startDesk("clear");
    const upload = (ticket: string, bytes: Uint8Array) =>
      fetch(`${desk.url}/upload/intake`, {
        method: "POST",
        headers: { authorization: `Bearer ${ticket}` },
        body: bytes.slice(),
      });
    const answer = async (request: string) => {
      const response = await fetch(`${desk.url}/upload/answer`, {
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
    // The world knew the item's id from the ticket alone, before anything was sent.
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
    // Once used, the link refuses, and the answer kept stays the pass.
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

    // A file sent straight to the desk has no answer kept, but its ticket still names its item.
    const straight = await desk.worldTicket({ kind: "sound", mode: "invited" });
    const direct = await fetch(`${desk.url}/intake`, {
      method: "POST",
      headers: { authorization: `Bearer ${straight}` },
      body: sound.slice(),
    });
    const { item: lost } = (await direct.json()) as { item: string };
    const named = await answer(await desk.answerRequest(decodeJwt(straight).jti as string));
    expect(named.body).toEqual({ status: "waiting", item: lost });
    expect(desk.items.has(lost)).toBe(true);
    await erase(lost);
    expect(desk.items.size).toBe(0);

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

  it("keeps an author's filter refusal of a page upload for the world, with that filter's category", async () => {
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
    const response = await fetch(`${desk.url}/upload/intake`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
      body: sound.slice(),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ category: "bad-language" });
    const read = await fetch(`${desk.url}/upload/answer`, {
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

  it("erases a page upload whose pass it could not keep for the world, and says so", async () => {
    const kept = memoryPageAnswers();
    const desk = await startDesk("clear", {
      pageAnswers: {
        async record(answer, untilMs) {
          if (answer.status === "passed") throw new Error("the store is out");
          await kept.record(answer, untilMs);
        },
        read: (item, atMs) => kept.read(item, atMs),
        erase: (item) => kept.erase(item),
      },
    });
    const ticket = await desk.worldTicket({ kind: "sound", mode: "invited" });
    const response = await fetch(`${desk.url}/upload/intake`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
      body: sound.slice(),
    });
    expect(response.status).toBe(503);
    const request = await desk.answerRequest(decodeJwt(ticket).jti as string);
    expect(await desk.desk.pageAnswer(request)).toMatchObject({
      status: "refused",
      category: "check-failed",
    });
    expect(desk.desk.counts()).toMatchObject({ passed: 0, refused: { "check-failed": 1 } });
    await desk.close();
  });

  it("keeps answers in the owner's store across restarts until they expire or are erased", async () => {
    const folder = await mkdtemp(join(tmpdir(), "answers-"));
    const store = await openBlobStore(`file://${folder}`);
    const item = randomUUID();
    const answer = { item, status: "passed", receipt: "PLANTED-RECEIPT" } as const;
    const until = Date.now() + 60_000;
    await grovePageAnswers(store).record(answer, until);
    expect(await grovePageAnswers(store).read(item, Date.now())).toEqual(answer);
    expect(await grovePageAnswers(store).read(randomUUID(), Date.now())).toBeUndefined();
    expect(await grovePageAnswers(store).read(item, until)).toBeUndefined();

    const holding = async () => {
      const files = await readdir(folder, { recursive: true, withFileTypes: true });
      const bytes = await Promise.all(
        files
          .filter((file) => file.isFile())
          .map((file) => readFile(join(file.parentPath, file.name))),
      );
      return bytes.filter((found) => found.includes("PLANTED-RECEIPT")).length;
    };
    expect(await holding()).toBe(1);
    // An erase that failed once its bytes were gone is done again, and one of nothing is no failure.
    vi.spyOn(store, "has").mockRejectedValueOnce(new Error("the store is out"));
    await expect(grovePageAnswers(store).erase(item)).rejects.toThrow("the store is out");
    for (const _ of [1, 2]) await grovePageAnswers(store).erase(item);
    expect(await holding()).toBe(0);
    expect(await grovePageAnswers(store).read(item, Date.now())).toBeUndefined();
  });
});
