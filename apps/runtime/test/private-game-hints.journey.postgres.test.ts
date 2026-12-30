// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A private player asks for progressively stronger hints without taking turns,
//   disclosing unseen names or bypassing pack costs.
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PrivateGameClient } from "../../../packages/client/src/index.js";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { call, serve } from "./private-game-http.js";

const win = { kind: "moved", spaceId: "beacon.tower" };

it("charges only the player for visible steps of the lighthouse win without taking turns", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "private-hints-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await writeLighthouseGame(pack, { win, hints: { policy: "walkthrough", cost: 1 } }, "forward");
  await serve(pack, async ({ origin, owner }) => {
    const { answer, token } = await call(origin, "", undefined, {});
    const path = `/${answer.gameId}`;
    const play = (suffix: string, body?: object) => call(origin, path + suffix, token, body);
    expect(await call(origin, path + "/hint", owner.credential, {}, 404)).toEqual({
      error: "unknown-game",
    });
    const client = new PrivateGameClient(origin);
    const ask = () => client.hint(answer.gameId, token);
    const id = answer.gameId;
    const off = { refusal: { code: "hints-off", reason: "Assists are off." } };
    expect(await ask()).toEqual(off);
    expect(await client.wayBack(id, token, "Lighthouse hall")).toEqual(off);
    expect(await client.availableActions(id, token)).toEqual(off);
    expect(await play("/hint")).toEqual({ hint: null });
    expect(await client.setAssists(id, token, true)).toEqual({ assists: true });
    expect(await client.wayBack(id, token, "Chart gallery")).toEqual({ assists: true, path: null });
    const request = { kind: "hint-request" };
    const nudge = { level: "nudge", text: "Consider another direction.", cost: 1 };
    const pointer = { level: "pointer", text: "Try one of the visible exits.", cost: 1 };
    const solution = { level: "answer", text: "Go north.", cost: 1 };
    for (const hint of [nudge, pointer, solution])
      expect(await ask()).toEqual({ assists: true, hint });
    expect(await play("")).toMatchObject({ assists: true, turn: 0, score: -3 });
    expect(await play("/why-score")).toEqual({
      assists: true,
      points: [2, 4, 6].map((cause) => ({ cause, cost: 1, event: { kind: "hint" } })),
    });
    expect(await play("/why?event=3")).toEqual({
      assists: true,
      event: { kind: "hint", cause: 2, ...nudge },
      cause: request,
    });
    const copy = await call(origin, path + "/copy", owner.credential, { position: 2 });
    expect(copy.answer).toMatchObject({ turn: 0, score: -1 });
    expect(await client.hint(copy.answer.gameId, copy.token)).toEqual(off);
    await client.setAssists(copy.answer.gameId, copy.token, true);
    expect(await client.hint(copy.answer.gameId, copy.token)).toEqual({
      assists: true,
      hint: pointer,
    });
    for (const exit of ["north", "up"]) await play("/act", { kind: "move", exit });
    expect(await play("")).toMatchObject({ turn: 2, score: -3, outcome: "won" });
    expect(await ask()).toEqual({
      assists: true,
      refusal: { code: "no-hint", reason: "No further hint is available." },
    });
    expect(await play("/undo", {})).toMatchObject({ turn: 1, score: -3 });
    expect(await client.wayBack(id, token, "Lantern room")).toEqual({
      assists: true,
      path: [{ exit: "up", place: "Lantern room" }],
    });
    expect(await client.wayBack(id, token, "Lantern room", { occurrence: 2 })).toEqual({
      assists: true,
      path: null,
    });
    expect(await client.availableActions(id, token)).toEqual({
      assists: true,
      actions: [{ kind: "move", exit: "up" }, { kind: "listen" }, { kind: "touch" }],
    });
    expect(await play("/start-over", {})).toMatchObject({ assists: true, turn: 0, score: 0 });
    expect(await client.setAssists(id, token, false)).toEqual({ assists: false });
    expect(await ask()).toEqual(off);
    expect(await client.availableActions(id, token)).toEqual(off);
    expect(await play("/why-score")).toEqual({ points: [] });
  });
}, 240_000);

it("refuses disabled hints in the pack's words without changing score or history", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "private-off-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const reason = "No clues today.";
  await writeLighthouseGame(pack, { win, hints: { policy: "off", offReason: reason } }, "forward");
  await serve(pack, async ({ origin }) => {
    const { answer, token } = await call(origin, "", undefined, {});
    const path = `/${answer.gameId}`;
    await call(origin, path + "/assists", token, { enabled: true });
    const before = await call(origin, path + "/journal", token);
    expect(await new PrivateGameClient(origin).hint(answer.gameId, token)).toEqual({
      assists: true,
      refusal: { code: "hints-off", reason },
    });
    expect(await call(origin, path, token)).toEqual({ ...answer, assists: true });
    expect(await call(origin, path + "/journal", token)).toEqual(before);
  });
}, 240_000);

it("shows an authored hint unless a recorded decision says it reveals something unseen", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "private-screen-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const lantern = "Pick up the lantern.";
  const painting = "Look behind the painting in the room above the hall.";
  const unseen = "Something nearby may help.";
  await writeLighthouseGame(
    pack,
    {
      win,
      points: [{ id: "grab", when: { kind: "pickup", objectId: "beacon.hammer" } }],
      hints: {
        policy: "authored",
        unseen,
        points: [{ point: "grab", nudge: lantern, pointer: painting, answer: lantern }],
      },
    },
    "forward",
  );
  const bodies: string[] = [];
  let failing = false;
  const gateway = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    if (failing) {
      res.writeHead(500).end();
      return;
    }
    const choice = body.includes("painting") ? "yes" : "no";
    const labels = Object.keys(JSON.parse(body).questions.q.criteria);
    const probabilities = Object.fromEntries(labels.map((label) => [label, +(label === choice)]));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        answers: { q: { type: "choice", choice, probabilities } },
        usage: { inputTokens: 10, outputTokens: 1 },
      }),
    );
  });
  onTestFinished(() => void gateway.close());
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const address = gateway.address();
  if (!address || typeof address === "string") throw new Error("missing gateway port");
  // The decision's state, found wherever the request carries it.
  const state = (body: string) => {
    const found: { hint: string; seen: string[]; unseen: string[] }[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === "string" && value.includes('"unseen"')) found.push(JSON.parse(value));
      else if (value && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(JSON.parse(body));
    return found[0];
  };
  await serve(
    pack,
    async ({ origin, owner }) => {
      const { answer, token } = await call(origin, "", undefined, {});
      const id = answer.gameId;
      const path = `/${id}`;
      const client = new PrivateGameClient(origin);
      const ask = () => client.hint(id, token);
      const shown = (level: string, text: string) => ({
        assists: true,
        hint: { level, text, cost: 0 },
      });
      // Assists that are off refuse the hint before any decision is paid for.
      expect(await ask()).toEqual({
        refusal: { code: "hints-off", reason: "Assists are off." },
      });
      expect(bodies).toHaveLength(0);
      expect(await client.setAssists(id, token, true)).toEqual({ assists: true });
      // Overlapping requests take turns, so each question is asked once.
      const both = await Promise.all([ask(), ask()]);
      expect(both).toContainEqual(shown("nudge", lantern));
      expect(both).toContainEqual(shown("pointer", unseen));
      expect(bodies.map((body) => state(body)?.hint)).toEqual([lantern, painting]);
      const asked = state(bodies[0]!);
      if (!asked) throw new Error("missing decision state");
      expect(asked.unseen).toContain("up");
      expect(asked.seen).toContain("Lighthouse hall");
      // The same hint in the same discovery state reuses the recorded verdict.
      expect(await ask()).toEqual(shown("answer", lantern));
      expect(bodies).toHaveLength(2);
      const { journal } = await call(origin, path + "/journal", token);
      const requests = journal.filter(({ kind }: { kind: string }) => kind === "hint-request");
      expect(requests).toEqual([1, 2, 3].map(() => ({ kind: "hint-request" })));
      const copy = await call(origin, path + "/copy", owner.credential, { position: 4 });
      const copied = copy.answer.gameId;
      await client.setAssists(copied, copy.token, true);
      expect(await client.hint(copied, copy.token)).toEqual(shown("answer", lantern));
      const replayed = await call(origin, `/${copied}/journal`, copy.token);
      expect(
        replayed.journal.flatMap((entry: { kind: string; text?: string }) =>
          entry.kind === "hint" ? [entry.text] : [],
        ),
      ).toEqual([lantern, unseen, lantern]);
      expect(bodies).toHaveLength(2);

      // A failed decision leaves the name screen to judge; nothing is recorded.
      failing = true;
      await call(origin, path + "/act", token, { kind: "move", exit: "north" });
      expect(await ask()).toEqual(shown("nudge", lantern));
      const failed = bodies.length;
      expect(failed).toBeGreaterThan(2);
      expect(await ask()).toEqual(shown("pointer", painting));
      expect(bodies.length).toBeGreaterThan(failed);
      const after = await call(origin, path + "/journal", token);
      expect(after.journal.filter(({ kind }: { kind: string }) => kind === "hint-request")).toEqual(
        [1, 2, 3, 4, 5].map(() => ({ kind: "hint-request" })),
      );
    },
    Date.now,
    // Loopback tariff (spend.ts): 50 per output token, reserving 1,024 for each call.
    { gatewayOrigin: `http://127.0.0.1:${address.port}`, spendCapMicrousd: 50 * 1024 * 20 },
  );
}, 240_000);
