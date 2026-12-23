import { importJWK, jwtVerify } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { REFUSAL_REASONS, type RefusalCategory } from "../src/refusals.js";
import { fixture, smallPhoto, startDesk } from "./recorded.js";

const DESCRIBED = "A red bicycle leans against a stone wall beside a pot of yellow flowers.";
const TRANSCRIBED = "Meet me by the old mill when the bell rings.";
const refused = (category: RefusalCategory, appeal = true) => ({
  error: "media-refused",
  category,
  reason: REFUSAL_REASONS[category],
  ...(appeal ? { appealToken: expect.any(String) } : {}),
});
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
        words,
        receipt: expect.any(String),
      });
      const { payload } = await jwtVerify(String(body.receipt), deskKey, {
        issuer: "clockgrove-media-desk",
        audience: "wickerfold",
      });
      expect([payload.sub, payload.item, payload.kind, payload.words]).toEqual([
        "player-7",
        body.item,
        kind,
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
      classifier: { classify: async () => Promise.reject(new Error("provider down")) },
    });
    const silent = await startDesk("clear", {
      classifier: { classify: () => new Promise(() => undefined) },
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

  it("accepts no photo without a working matcher while recordings still pass", async () => {
    const desk = await startDesk("clear", {
      matcher: {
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
