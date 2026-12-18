import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { TEST_ISSUER } from "../local/test-issuer.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const browser = "https://play.example";

async function serve<T>(
  pack: string,
  play: (line: LocalWorldReady) => Promise<T>,
  privateGameNow = Date.now,
  privateGameOwnerConversation = true,
) {
  const stop = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<LocalWorldReady>();
  const running = runLocalWorld(
    {
      pack,
      clientOrigins: [browser],
      privateGameDirectory: join(pack, "state"),
      privateGameNow,
      privateGameOwnerConversation,
      port: 0,
      sessionMs: 5 * 60_000,
    },
    ready.resolve,
    stop.promise,
  );
  try {
    return await play(
      await Promise.race([
        ready.promise,
        running.then(() => {
          throw new Error("Stopped before ready");
        }),
      ]),
    );
  } finally {
    stop.resolve();
    await running;
  }
}

async function call(origin: string, path: string, token?: string, body?: object, status = 200) {
  const response = await fetch(`${origin}/v1/private-games${path}`, {
    method: body ? "POST" : "GET",
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  expect(response.status).toBe(status);
  return JSON.parse(await response.text());
}

async function playWithNotes({ origin, owner, player }: LocalWorldReady) {
  const records: object[] = [];
  async function send(
    tool: string,
    words: string,
    outcome: string,
    path: string,
    body?: object,
    token?: string,
    effects = {},
  ) {
    const note = { tool, app: "text", version: "1", words };
    const sequence = records.length + 1;
    const traceId = String(sequence).padStart(32, "0");
    const response = await fetch(`${origin}/v1/private-games${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "Clockgrove-Call": Buffer.from(JSON.stringify(note)).toString("base64url"),
        traceparent: `00-${traceId}-123456789abcdef0-01`,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("clockgrove-call-sequence")).toBe(String(sequence));
    expect(response.headers.get("traceresponse")?.split("-")[1]).toBe(traceId);
    records.push({
      ...note,
      sequence,
      traceId,
      outcome,
      wordLength: words.length,
      commandId: null,
      journalPosition: null,
      points: [],
      rule: null,
      answerBytes: null,
      elapsedMs: null,
      modelCalls: [],
      ...effects,
    });
    return JSON.parse(await response.text());
  }
  const { answer, token } = await send("begin", "Play", "started", "", {}, undefined, {
    journalPosition: 1,
  });
  const id = `/${answer.gameId}`;
  const calls = `${id}/calls`;
  const model = {
    feature: "parse",
    requestedModel: "a",
    servedModel: "b",
    inputTokens: 12,
    outputTokens: 2,
    costUsd: null,
    latencyMs: 15,
    firstTextMs: 10,
  };
  const completion = { answerBytes: 28, elapsedMs: 21, modelCalls: [model] };
  await send("parse", "  quoi ? 🐝", "not-understood", calls, {}, token, completion);
  const complete = `${calls}/2/complete`;
  await call(origin, complete, player.credential, completion, 404);
  await call(
    origin,
    complete,
    token,
    { ...completion, modelCalls: [{ ...model, prompt: "hidden" }] },
    400,
  );
  await call(origin, complete, token, completion);
  await call(origin, complete, token, { ...completion, answerBytes: 0 }, 409);
  await send("walk", "Up", "no-exit", `${id}/act`, { kind: "move", exit: "up" }, token, {
    rule: "Exit from the current room",
  });
  const north = { kind: "move", exit: "north" };
  expect(
    await send("walk", "North", "won", `${id}/act`, north, token, {
      commandId: "2",
      journalPosition: 2,
      points: ["charts"],
    }),
  ).toMatchObject({ turn: 1, outcome: "won" });
  expect(await send("history", "Recap", "ok", `${id}/journal`, undefined, token)).toEqual({
    journal: [
      { kind: "started", gameId: answer.gameId, guestId: answer.guestId },
      { kind: "action", action: north },
      { kind: "point", id: "charts", cause: 2 },
    ],
  });
  for (const credential of [token, player.credential])
    await call(origin, calls, credential, undefined, 403);
  const first = await call(origin, `${calls}?limit=2`, owner.credential);
  const rest = await call(origin, `${calls}?after=2`, owner.credential);
  expect(first).toEqual({ calls: records.slice(0, 2) });
  expect(rest).toEqual({ calls: records.slice(2) });
  for (const credential of [token, owner.credential])
    expect(JSON.stringify([first, rest])).not.toContain(credential);
  return calls;
}

it("isolates guest and visitor games, explains refusals and resumes a scored game across server restart", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "private-world-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const when = { kind: "moved", spaceId: "beacon.gallery" };
  await writeLighthouseGame(
    pack,
    { points: [{ id: "charts", when }], win: { points: ["charts"] } },
    "cyclic",
  );
  const north = { kind: "move", exit: "north" };
  const { answer, token, calls } = await serve(pack, async (world) => {
    const { origin, player } = world;
    await call(origin, "", "invalid", {}, 401);
    const visitor = await call(origin, "", player.credential, {});
    expect(visitor.identity).toEqual({ issuer: TEST_ISSUER, subject: "local-player" });
    expect(visitor).not.toHaveProperty("token");
    const games = `${origin}/v1/private-games`;
    const start = await fetch(games, { method: "POST", headers: { origin: browser }, body: "{}" });
    expect(start.status).toBe(200);
    expect(start.headers.get("access-control-allow-origin")).toBe(browser);
    const guest = JSON.parse(await start.text());
    expect(guest.identity).toEqual({
      issuer: "urn:clockgrove:private-games",
      subject: expect.any(String),
    });
    expect(guest.answer).toMatchObject({ turn: 0, score: 0, outcome: "playing", inventory: [] });
    const id = `/${guest.answer.gameId}`;
    const preflight = await fetch(`${games}${id}/act`, {
      method: "OPTIONS",
      headers: {
        origin: browser,
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(browser);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
    await call(origin, id, player.credential, undefined, 404);
    const act = (action: object) => call(origin, `${id}/act`, guest.token, action);
    const refusal = { code: "no-exit", reason: "There is no such exit here." };
    expect(await act({ kind: "move", exit: "up" })).toMatchObject({ turn: 0, refusal });
    expect(await call(origin, `${id}/why`, guest.token)).toEqual({
      refusal: { ...refusal, rule: "Exit from the current room" },
    });
    const objectId = "beacon.hammer";
    expect(await act({ kind: "drop", objectId })).toMatchObject({
      turn: 0,
      refusal: { code: "not-held" },
    });
    expect(
      await act({ kind: "use", toolId: objectId, targetId: objectId, use: "open" }),
    ).toMatchObject({ turn: 0, refusal: { code: "same-object" } });
    for (const kind of ["light", "put-out"])
      expect(await act({ kind, target: "absent" })).toMatchObject({
        turn: 0,
        refusal: { code: "unknown-target" },
      });
    expect(await act({ kind: "listen" })).toMatchObject({ turn: 1 });
    expect(await act({ kind: "touch" })).toMatchObject({ turn: 2 });
    expect(await act({ kind: "take", objectId })).toMatchObject({ turn: 3, inventory: [objectId] });
    expect(await call(origin, `/${visitor.answer.gameId}`, player.credential)).toEqual(
      visitor.answer,
    );
    expect(await act({ kind: "put", objectId, containerId: "beacon.chest" })).toMatchObject({
      turn: 4,
      inventory: [],
    });
    expect(await call(origin, `${id}/start-over`, guest.token, {})).toEqual(guest.answer);
    expect(await act(north)).toMatchObject({ turn: 1, score: 1, outcome: "won" });
    return { ...guest, calls: await playWithNotes(world) };
  });
  await serve(
    pack,
    async ({ origin, owner }) => {
      expect(await call(origin, `${calls}?after=1&limit=1`, owner.credential)).toMatchObject({
        calls: [{ sequence: 2, words: "redacted", wordLength: 11 }],
      });
      const read = (suffix: string) => call(origin, `/${answer.gameId}${suffix}`, token);
      const post = (op: string, body = {}) => call(origin, `/${answer.gameId}/${op}`, token, body);
      expect(await read("/score")).toEqual({ score: 1 });
      expect(await read("/why-score")).toEqual({
        points: [{ id: "charts", cause: 7, event: when }],
      });
      expect(await read("/journal")).toEqual({
        journal: [
          { kind: "started", gameId: answer.gameId, guestId: answer.guestId },
          ...[
            { kind: "listen" },
            { kind: "touch" },
            { kind: "pickup", objectId: "beacon.hammer" },
            { kind: "put", objectId: "beacon.hammer", containerId: "beacon.chest" },
          ].map((action) => ({ kind: "action", action })),
          { kind: "start-over" },
          { kind: "action", action: north },
          { kind: "point", id: "charts", cause: 7 },
        ],
      });
      expect(await read("")).toMatchObject({ turn: 1, score: 1, outcome: "won" });
      expect(await post("undo")).toEqual(answer);
      expect(await post("act", north)).toMatchObject({ turn: 1, outcome: "won" });
      expect(await post("restart")).toEqual(answer);
    },
    Date.now,
    false,
  );
}, 240_000);

it("retains the journal and controls after a win fills 1024 events", async ({ onTestFinished }) => {
  const pack = await mkdtemp(join(tmpdir(), "private-world-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const when = { kind: "moved", spaceId: "beacon.gallery" };
  const points = Array.from({ length: 1022 }, (_, i) => ({ id: `award-${i}`, when }));
  await writeLighthouseGame(pack, { points, win: when }, "cyclic");
  await serve(pack, async ({ origin }) => {
    const { answer, token } = await call(origin, "", undefined, {});
    const post = (op: string, body = {}) => call(origin, `/${answer.gameId}/${op}`, token, body);
    const north = { kind: "move", exit: "north" };
    expect(await post("act", north)).toMatchObject({ turn: 1, score: 1022, outcome: "won" });
    for (const op of ["undo", "start-over", "restart"]) expect(await post(op)).toEqual(answer);
    expect(await call(origin, `/${answer.gameId}/journal`, token)).toEqual({
      journal: [
        { kind: "started", gameId: answer.gameId, guestId: answer.guestId },
        { kind: "action", action: north },
        ...points.map(({ id }) => ({ kind: "point", id, cause: 2 })),
        { kind: "undo", action: 2 },
        { kind: "start-over" },
        { kind: "start-over" },
      ],
    });
  });
}, 240_000);

it("retires guest and signed-in games from the last player read or action", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "private-world-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await writeLighthouseGame(
    pack,
    { points: [], win: { kind: "moved", spaceId: "beacon.gallery" } },
    "cyclic",
  );
  const hour = 3_600_000;
  const day = 24 * hour;
  let now = 0;
  await serve(
    pack,
    async ({ origin, player, owner }) => {
      const { answer, token } = await call(origin, "", undefined, {});
      const read = (await call(origin, "", token, {})).answer;
      const acted = (await call(origin, "", token, {})).answer;
      const signed = (await call(origin, "", player.credential, {})).answer;
      const root = join(pack, "state");
      const [scope] = await readdir(root);
      if (!scope) throw new Error("Missing private game directory");
      using db = new DatabaseSync(join(root, scope, "games.sqlite"), { readOnly: true });
      // Observe storage without restarting any game's clock.
      const ids = db.prepare("SELECT id FROM games ORDER BY id");
      const stored = (...expected: string[]) =>
        expect(ids.all().map((row) => row.id)).toEqual(expected.sort());
      const missing = { error: "unknown-game" };
      now = 10 * day;
      expect(await call(origin, `/${read.gameId}`, token)).toEqual(read);
      expect(
        await call(origin, `/${acted.gameId}/act`, token, { kind: "move", exit: "north" }),
      ).toMatchObject({ turn: 1 });
      expect(await call(origin, `/${acted.gameId}/calls?after=1`, owner.credential)).toMatchObject({
        calls: [{ sequence: 2, outcome: "won", rule: "win", points: [] }],
      });
      now = 13 * day + 23 * hour;
      const complete = `/${answer.gameId}/calls/1/complete`;
      const timing = { answerBytes: 48, elapsedMs: 11 };
      await call(origin, complete, token, timing);
      await call(origin, complete, token, timing, 409);
      expect(await call(origin, `/${answer.gameId}`, owner.credential, undefined, 404)).toEqual(
        missing,
      );
      stored(answer.gameId, read.gameId, acted.gameId, signed.gameId);
      const calls = db.prepare("SELECT game_id FROM game_calls WHERE game_id = ?");
      const audit = db.prepare("SELECT principal_id FROM game_call_audit WHERE game_id = ?");
      const inspect = () => call(origin, `/${answer.gameId}/calls`, owner.credential);
      expect(await inspect()).toMatchObject({
        calls: [{ sequence: 1, tool: "start", words: null }],
      });
      await inspect();
      expect(calls.all(answer.gameId)).toEqual([{ game_id: answer.gameId }]);
      expect(audit.all(answer.gameId)).toEqual([
        { principal_id: owner.principalId },
        { principal_id: owner.principalId },
      ]);
      now = 14 * day;
      expect(await call(origin, `/${answer.gameId}/journal`, token, undefined, 404)).toEqual(
        missing,
      );
      expect(await call(origin, `/${answer.gameId}/undo`, owner.credential, {}, 404)).toEqual(
        missing,
      );
      stored(read.gameId, acted.gameId, signed.gameId);
      expect(calls.all(answer.gameId)).toEqual([]);
      expect(audit.all(answer.gameId)).toEqual([]);
      now = 23 * day;
      expect(await call(origin, `/${read.gameId}`, token)).toEqual(read);
      expect(await call(origin, `/${acted.gameId}/undo`, token, {})).toEqual(acted);
      now = 364 * day;
      await call(origin, `/${read.gameId}`, token, undefined, 404);
      stored(signed.gameId);
      now = 365 * day;
      expect(await call(origin, `/${signed.gameId}`, player.credential, undefined, 404)).toEqual(
        missing,
      );
      stored();
    },
    () => now,
  );
}, 240_000);
