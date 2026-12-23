import { beforeAll, describe, expect, it } from "vitest";
import { createDesk } from "../src/desk.js";
import { REFUSAL_REASONS } from "../src/refusals.js";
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
    const desk = await startDesk("clear", { budgetMicrousd: 8_000, itemReserveMicrousd: 3_530 });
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

  it("reserves each item's spending before paid work, so items checked at once stay in budget", async () => {
    const desk = await startDesk("clear", { budgetMicrousd: 2_000, itemReserveMicrousd: 830 });
    const answers = await Promise.all([1, 2, 3].map(() => desk.send("sound", "invited", sound)));
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 200, 402]);
    expect(desk.desk.counts().spentMicrousd).toBe(2 * 830);
    await desk.close();
  });

  it("counts a finished transcription and holds the reservation of a judge call still running", async () => {
    const desk = await startDesk("clear", {
      budgetMicrousd: 3_000,
      itemReserveMicrousd: 1_000,
      decider: { pick: () => new Promise(() => undefined) },
      deadlineMs: 200,
    });
    for (const spent of [800, 1_600]) {
      expect((await desk.send("sound", "invited", sound)).status).toBe(504);
      expect(desk.desk.counts().spentMicrousd).toBe(spent);
    }
    expect((await desk.send("sound", "invited", sound)).status).toBe(402);
    await desk.close();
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
