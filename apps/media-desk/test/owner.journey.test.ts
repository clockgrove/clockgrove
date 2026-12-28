import { beforeAll, describe, expect, it } from "vitest";
import { createDesk } from "../src/desk.js";
import type { LedgerState } from "@clockgrove/media-factory/ports.js";
import { REFUSAL_REASONS } from "@clockgrove/media-factory/refusals.js";
import { createDeskServer } from "../src/server.js";
import { fixture, OWNER_TOKEN, recordedDeps, smallPhoto, startDesk } from "./recorded.js";

let photo: Uint8Array;
const sound = fixture("voice-memo.m4a");
beforeAll(async () => {
  photo = await smallPhoto();
});
const leaves = (value: unknown): unknown[] =>
  typeof value === "object" && value !== null ? Object.values(value).flatMap(leaves) : [value];

describe("a sender appeals a refusal, a person decides, and the owner sees counts and a budget", () => {
  it("runs an appeal from refusal to decision and counts a mix with numbers only", async () => {
    const desk = await startDesk("sexual-content");
    const call = (path: string, token: string, body?: unknown) =>
      fetch(`${desk.url}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    expect((await desk.send("sound", "open", sound)).status).toBe(200);
    expect((await call("/intake", "not-a-ticket", {})).status).toBe(401);
    const refused = await desk.send("photo", "open", photo);
    expect(refused.status).toBe(422);
    const appealToken = String(refused.body.appealToken);

    const appealed = await call("/appeals", "", { appealToken });
    expect(appealed.status).toBe(201);
    const { id } = (await appealed.json()) as { id: string };
    expect(await (await call("/appeals", "", { appealToken })).json()).toEqual({
      id,
      status: "open",
    });
    expect((await call("/appeals", "", { appealToken: "forged" })).status).toBe(401);

    for (const [path, body] of [
      ["/owner/counts", undefined],
      ["/owner/appeals", undefined],
      [`/owner/appeals/${id}`, { decision: "upheld" }],
    ] as const) {
      const response = await call(path, "wrong-owner-token", body);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    expect(await (await call("/owner/appeals", OWNER_TOKEN)).json()).toEqual({
      appeals: [
        {
          id,
          refusal: expect.any(String),
          world: "wickerfold",
          sender: "player-7",
          category: "sexual-content",
          mode: "open",
          at: expect.any(String),
          status: "open",
        },
      ],
    });
    const decided = await call(`/owner/appeals/${id}`, OWNER_TOKEN, { decision: "overturned" });
    expect(await decided.json()).toEqual({ id, status: "overturned" });
    expect(await (await call(`/appeals/${id}`, appealToken)).json()).toEqual({
      id,
      status: "overturned",
    });
    expect((await call(`/appeals/${id}`, "someone-else")).status).toBe(404);

    const counts = await (await call("/owner/counts", OWNER_TOKEN)).json();
    expect(counts).toEqual({
      held: 2,
      passed: 1,
      matched: 0,
      refused: { ticket: 1, "sexual-content": 1 },
      spentMicrousd: 830 + 1000 + 1000,
      budgetMicrousd: 1_000_000,
      paintings: [],
    });
    expect(leaves(counts).every((value) => typeof value === "number")).toBe(true);
    await desk.close();
  });

  it("gives a match no appeal path", async () => {
    const desk = await startDesk("match");
    const { body } = await desk.send("photo", "invited", photo);
    expect(body).toEqual({
      error: "media-refused",
      category: "not-accepted",
      reason: REFUSAL_REASONS["not-accepted"],
    });
    expect(desk.desk.listAppeals()).toEqual([]);
    expect(desk.desk.counts()).toMatchObject({ matched: 1, refused: {} });
    await desk.close();
  });

  it("refuses the item that would start once spending reaches the budget, before any paid call", async () => {
    const desk = await startDesk("clear", { budgetMicrousd: 2 * (1000 + 1000 + 1500 + 30) });
    for (let sent = 0; sent < 2; sent += 1)
      expect((await desk.send("photo", "invited", photo)).status).toBe(200);
    const paid = desk.calls.length;
    expect(desk.desk.counts().spentMicrousd).toBe(2 * (1000 + 1000 + 1500 + 30));
    expect(await desk.send("photo", "invited", photo)).toEqual({
      status: 402,
      body: { error: "media-refused", category: "budget", reason: REFUSAL_REASONS.budget },
    });
    expect(desk.calls.length).toBe(paid);
    expect(desk.desk.counts().refused).toEqual({ budget: 1 });
    await desk.close();
  });

  it("reserves each call's stated maximum first: three recordings at once never spend past 800 µUSD", async () => {
    const desk = await startDesk("clear", { budgetMicrousd: 800 });
    const answers = await Promise.all([1, 2, 3].map(() => desk.send("sound", "invited", sound)));
    // One transcription fits; the judge's 30 µUSD after it would pass the budget, so nothing passes.
    expect(answers.map((answer) => answer.status)).toEqual([402, 402, 402]);
    expect(answers.every((answer) => answer.body.appealToken === undefined)).toBe(true);
    expect(desk.calls.filter((call) => call === "transcriber")).toHaveLength(1);
    expect(desk.calls).not.toContain("decider");
    expect(desk.items.size).toBe(0);
    expect(desk.desk.counts().spentMicrousd).toBe(800);
    await desk.close();
  });

  it("never calls an adapter that states no maximum while a budget is set", async () => {
    const set = await recordedDeps("clear");
    const transcriber = { transcribe: set.deps.transcriber.transcribe };
    const budgeted = await createDesk({ ...set.deps, transcriber });
    const ticket = () => set.worldTicket({ kind: "sound", mode: "invited" });
    expect(await budgeted.intake(await ticket(), sound.slice())).toMatchObject({
      category: "check-failed",
    });
    expect(set.calls).toEqual([]);
    const unbudgeted = await createDesk({
      ...set.deps,
      transcriber,
      budgetMicrousd: Number.POSITIVE_INFINITY,
    });
    expect(await unbudgeted.intake(await ticket(), sound.slice())).toMatchObject({
      status: "passed",
    });
  });

  it("counts a finished transcription and holds the reservation of a judge call still running", async () => {
    const desk = await startDesk("clear", {
      budgetMicrousd: 1_700,
      decider: { maxCostMicrousd: () => 30, pick: () => new Promise(() => undefined) },
      deadlineMs: 200,
    });
    for (const spent of [800, 1_600]) {
      expect((await desk.send("sound", "invited", sound)).status).toBe(504);
      expect(desk.desk.counts().spentMicrousd).toBe(spent);
    }
    // 1,600 spent and 60 held by the two judge calls: another 800 would pass 1,700.
    expect((await desk.send("sound", "invited", sound)).status).toBe(402);
    expect(desk.desk.counts().spentMicrousd).toBe(1_600);
    await desk.close();
  });

  it("hands the ledger over on close: a closed desk's retries never overwrite its successor's spending", async () => {
    let failing = true;
    let stored: LedgerState | undefined;
    const afterClose: LedgerState[] = [];
    let handedOver = false;
    const ledger = {
      load: async () => (stored === undefined ? undefined : structuredClone(stored)),
      save: async (state: LedgerState) => {
        if (handedOver) afterClose.push(structuredClone(state));
        if (failing) throw new Error("the store is out");
        stored = structuredClone(state);
      },
    };
    const set = await recordedDeps("clear", { ledger, eraseRetryMs: 20, budgetMicrousd: 830 });
    const first = await createDesk(set.deps);
    // The refused ticket's save fails, and the first desk keeps retrying until it is closed.
    expect(await first.intake("not a ticket", new Uint8Array(4))).toMatchObject({
      category: "ticket",
    });
    // Every caller shares one shutdown, so one last save runs, and its failure reaches each caller:
    // nobody mistakes the lost spending for a finished hand-over.
    const saves = afterClose.length;
    handedOver = true;
    const closing = first.close();
    expect(first.close()).toBe(closing);
    await expect(closing).rejects.toThrow("can't be handed over");
    expect(afterClose.length - saves).toBe(1);
    afterClose.length = 0;
    failing = false;
    const second = await createDesk(set.deps);
    const ticket = await set.worldTicket({ kind: "sound", mode: "invited" });
    expect(await second.intake(ticket, sound.slice())).not.toHaveProperty("error");
    expect(second.counts().spentMicrousd).toBe(830);
    // Long past the first desk's retry wait: nothing it held was written after it closed.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(afterClose.every((state) => (state.counts.refused.ticket ?? 0) === 0)).toBe(true);
    expect(stored).toMatchObject({ spentMicrousd: 830, counts: { passed: 1 } });
    await second.close();
  });

  it("drains a check under way before handing the ledger over, and admits nothing once closing", async () => {
    let stored: LedgerState | undefined;
    const ledger = {
      load: async () => (stored === undefined ? undefined : structuredClone(stored)),
      save: async (state: LedgerState) => {
        stored = structuredClone(state);
      },
    };
    const set = await recordedDeps("clear", { ledger, budgetMicrousd: 830 });
    const ticket = () => set.worldTicket({ kind: "sound", mode: "invited" });
    const first = await createDesk(set.deps);
    const admission = await first.admit(await ticket());
    if ("error" in admission) throw new Error("not admitted");
    // The recording is still being cleaned, before its first paid call, when the desk closes.
    const checked = first.check(admission, sound.slice());
    const closing = first.close();
    expect(await first.admit(await ticket())).toMatchObject({ category: "busy" });
    expect(await checked).toMatchObject({ status: "passed" });
    await closing;
    expect(stored).toMatchObject({ spentMicrousd: 830, counts: { passed: 1 } });
    // The successor starts from what the first spent, so the shared budget is spent once.
    const second = await createDesk(set.deps);
    expect(await second.intake(await ticket(), sound.slice())).toMatchObject({
      category: "budget",
    });
    expect(set.calls.filter((call) => call === "transcriber")).toHaveLength(1);
    await second.close();
  });

  it("counts a busy refusal for an admission still waiting for its file in the ledger it hands over", async () => {
    let stored: LedgerState | undefined;
    const ledger = {
      load: async () => (stored === undefined ? undefined : structuredClone(stored)),
      save: async (state: LedgerState) => {
        stored = structuredClone(state);
      },
    };
    const set = await recordedDeps("clear", { ledger });
    const first = await createDesk(set.deps);
    const admission = await first.admit(await set.worldTicket({ kind: "sound", mode: "invited" }));
    if ("error" in admission) throw new Error("not admitted");
    // The upload's body is still on its way when the desk closes and hands its ledger over.
    await first.close();
    expect(stored?.counts.refused.busy).toBe(1);
    // The body arriving later meets the same busy refusal, counted once, and keeps nothing.
    const bytes = sound.slice();
    expect(await first.check(admission, bytes)).toMatchObject({ category: "busy" });
    expect(bytes.every((byte) => byte === 0)).toBe(true);
    expect(first.counts().refused.busy).toBe(1);
    const second = await createDesk(set.deps);
    expect(second.counts().refused.busy).toBe(1);
    expect(set.calls).toHaveLength(0);
    await second.close();
  });

  it("refuses to start with an empty or short owner token, and never takes a missing bearer", async () => {
    const desk = await createDesk((await recordedDeps("clear")).deps);
    for (const ownerToken of ["", "   ", "short"])
      expect(() => createDeskServer(desk, { ownerToken })).toThrow("owner token");
    const running = await startDesk("clear");
    const response = await fetch(`${running.url}/owner/counts`);
    expect(response.status).toBe(401);
    await running.close();
  });
});
