// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 9
// test-claim: An authenticated visitor and a guest play isolated private games over HTTP across a
//   local server restart.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, expect, it, vi } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { TEST_ISSUER } from "../local/test-issuer.js";
import * as localWorld from "../local/world.js";
import { browser, call, serve } from "./private-game-http.js";

// Only the compiled code is shared. Each start still provisions a fresh runtime and database.
const { runLocalWorld } = localWorld;
let workerScript: string;
function withWorker(privateGameOwnerConversation = true): typeof runLocalWorld {
  return (options, ...args) =>
    runLocalWorld({ ...options, workerScript, privateGameOwnerConversation }, ...args);
}

beforeAll(async () => {
  const directory = await mkdtemp(join(tmpdir(), "private-worker-"));
  try {
    workerScript = await localWorld.bundleLocalWorker(directory);
    const runtime = vi.spyOn(localWorld, "runLocalWorld").mockImplementation(withWorker());
    return async () => {
      runtime.mockRestore();
      await rm(directory, { recursive: true, force: true });
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
});

async function playWithNotes({ origin, owner, player }: localWorld.LocalWorldReady) {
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
  const timing = { answerBytes: 28, elapsedMs: 21 };
  const input = { privacyClass: "conversation", text: "Parse:  quoi ? 🐝" };
  const completion = { ...timing, modelCalls: [{ ...model, input }] };
  await send("parse", "  quoi ? 🐝", "not-understood", calls, {}, token, {
    ...timing,
    modelCalls: [{ ...model, callId: "2.1" }],
  });
  const complete = `${calls}/2/complete`;
  await call(origin, complete, player.credential, completion, 404);
  await call(
    origin,
    complete,
    token,
    { ...completion, modelCalls: [{ ...model, input, prompt: "hidden" }] },
    400,
  );
  expect(await call(origin, complete, token, { ...timing, modelCalls: [model] }, 400)).toEqual({
    error: "invalid-completion",
  });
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
    refusals: [{ code: "no-exit", reason: "There is no such exit here." }],
    journal: [
      { kind: "started", gameId: answer.gameId, guestId: answer.guestId, place: "Lighthouse hall" },
      { kind: "action", action: north, place: "Chart gallery" },
      { kind: "point", cause: 2 },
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
    const { origin, player, owner, scope } = world;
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
    expect(guest.answer).toMatchObject({
      turn: 0,
      score: 0,
      outcome: "playing",
      inventory: [],
      light: "daylight",
    });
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
    const denied = { error: "authorization_refused" };
    const spend = (credential: string) =>
      fetch(`${origin}/v1/runtime/spend`, { headers: { authorization: `Bearer ${credential}` } });
    const status = await spend(owner.credential);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({
      capMicrousd: 10_000,
      spentMicrousd: 0,
      refusedCalls: 0,
      code: null,
    });
    const ledger = {
      journal: {},
      "causal-chain": { commandId: "move" },
      why: { commandId: "move" },
      flashback: { eventId: "move" },
      "why/counterfactual": {
        commandId: "move",
        draftIndex: 1,
        previewTimelineId: "preview",
        interventions: [{ kind: "need", need: "hunger", value: 3500 }],
      },
      // Inspection includes the model attempts, their costs and protected prompt.
      "runs/inspect": { runId: "run" },
      "runs/search": { sessionId: "session" },
      "context/inspect": { sessionId: "session", turn: 1 },
      "decision-cognition": { commandId: "move", draftIndex: 1 },
      "usage/query": {},
      "model-costs/query": { groupBy: "world", fromMs: 0, toMs: 1 },
    };
    const reads = ["answer", "score", "why-score", "journal", "why"];
    const [root] = await readdir(join(pack, "state"));
    const db = new DatabaseSync(join(pack, "state", root!, "games.sqlite"), { readOnly: true });
    try {
      for (const [credential, viewer, other] of [
        [player.credential, visitor.answer.guestId, guest.answer.gameId],
        [guest.token, guest.answer.guestId, visitor.answer.gameId],
      ]) {
        for (const op of reads)
          expect(
            await call(
              origin,
              `/${other}${op === "answer" ? "" : `/${op}`}`,
              credential,
              undefined,
              403,
            ),
          ).toEqual(denied);
        const cost = await spend(credential);
        expect(cost.status).toBe(403);
        expect(await cost.json()).toEqual(denied);
        for (const [path, input] of Object.entries(ledger)) {
          const version =
            path === "journal" || path === "causal-chain" ? { schemaVersion: 1 } : { version: 1 };
          const res = await fetch(`${origin}/v1/runtime/${path}`, {
            method: "POST",
            headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
            body: JSON.stringify({ ...version, ...scope, ...input }),
          });
          expect(res.status, path).toBe(403);
          expect(await res.json()).toEqual(denied);
        }
        expect(
          db
            .prepare(
              "SELECT operation, game_id FROM read_audit WHERE viewer=? AND decision='deny' ORDER BY rowid",
            )
            .all(viewer),
        ).toEqual([
          ...reads.map((operation) => ({ operation, game_id: other })),
          { operation: "/v1/runtime/spend", game_id: null },
          ...Object.keys(ledger).map((path) => ({
            operation: `/v1/runtime/${path}`,
            game_id: null,
          })),
        ]);
      }
    } finally {
      db.close();
    }
    const act = (action: object) => call(origin, `${id}/act`, guest.token, action);
    const refusal = { code: "no-exit", reason: "There is no such exit here." };
    expect(await act({ kind: "move", exit: "up" })).toMatchObject({ turn: 0, refusal });
    expect(await call(origin, `${id}/why`, guest.token)).toEqual({ refusal });
    expect(await call(origin, `${id}/why`, owner.credential)).toEqual({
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
    for (const kind of ["light", "extinguish"])
      expect(await act({ kind, target: "absent" })).toMatchObject({
        turn: 0,
        refusal: { code: "unknown-target" },
      });
    for (const alias of [
      { kind: "put-out", target: "absent" },
      { kind: "take", objectId },
    ])
      expect(await call(origin, `${id}/act`, guest.token, alias, 400)).toEqual({
        error: "invalid-action",
      });
    expect(await act({ kind: "listen" })).toMatchObject({ turn: 1, light: "daylight" });
    expect(await act({ kind: "touch" })).toMatchObject({ turn: 2, light: "daylight" });
    const hammer = {
      id: objectId,
      name: "Hammer",
      description: "A claw hammer with a worn ash handle.",
    };
    expect(guest.answer.look.entities).toContainEqual(hammer);
    expect(await act({ kind: "pickup", objectId })).toMatchObject({
      turn: 3,
      inventory: [hammer],
    });
    expect(await call(origin, `/${visitor.answer.gameId}`, player.credential)).toEqual(
      visitor.answer,
    );
    expect(await act({ kind: "put", objectId, containerId: "beacon.chest" })).toMatchObject({
      turn: 4,
      inventory: [],
    });
    expect(await call(origin, `${id}/start-over`, guest.token, {})).toEqual(guest.answer);
    expect(await act(north)).toMatchObject({ turn: 1, score: 1, outcome: "won" });
    const visit = { kind: "action", action: north, place: "Chart gallery" };
    for (const [credential, start, cause, carried] of [
      [guest.token, guest.answer, 7, []],
      [player.credential, visitor.answer, 3, [hammer]],
    ]) {
      const path = `/${start.gameId}`;
      const read = (suffix: string) => call(origin, path + suffix, credential);
      if (credential === player.credential) {
        await call(origin, `${path}/act`, credential, { kind: "move", exit: "up" });
        await call(origin, `${path}/act`, credential, { kind: "pickup", objectId });
        await call(origin, `${path}/act`, credential, north);
      }
      const current = await read("");
      expect(current.look).toEqual({
        ok: true,
        name: "Chart gallery",
        description: "A brass rail holds old charts flat against the sea breeze.",
        exits: [{ name: "south" }, { name: "up" }],
        entities: [
          {
            id: "beacon.pilot",
            name: "Pilot",
            description: "A harbor pilot with a folded tide table.",
          },
        ],
      });
      expect(current.inventory).toEqual(carried);
      expect(current.light).toBe("daylight");
      const history = await read("/journal");
      const point = { kind: "point", cause };
      expect(history.journal.slice(-2)).toEqual([visit, point]);
      const answers = [
        start,
        current,
        history,
        await read("/score"),
        await read("/why-score"),
        await read("/why"),
      ];
      expect(answers.slice(-3)).toEqual([
        { score: 1, maximumScore: 1 },
        { points: [{ cause, event: { kind: "moved" } }] },
        { refusal: null },
      ]);
      for (const [i, event] of history.journal.entries()) {
        const why = await read(`/why?event=${i + 1}`);
        expect(why).toEqual(i === cause ? { event: point, cause: visit } : { event });
        answers.push(why);
      }
      expect(await read("/why?refusal=1")).toEqual({ refusal });
      for (const [i, reason] of history.refusals.entries()) {
        const why = await read(`/why?refusal=${i + 1}`);
        expect(why).toEqual({ refusal: reason });
        answers.push(why);
      }
      // The unvisited tower contains a lamp. Its only hint here is the exit named up.
      expect(JSON.stringify(answers)).not.toMatch(
        /lantern room|lamp|oil store|beacon\.(tower|hall|gallery|store)|"charts"|"rule"|"spaceId"/i,
      );
      expect(await call(origin, `${path}/why-score`, owner.credential)).toEqual({
        points: [{ id: "charts", cause, event: when }],
      });
      expect(await call(origin, `${path}/why?refusal=1`, owner.credential)).toEqual({
        refusal: { ...refusal, rule: "Exit from the current room" },
      });
      expect((await call(origin, path, owner.credential)).look.exits).toContainEqual({
        name: "up",
        to: "beacon.tower",
        destination: "Lantern room",
      });
    }
    return { ...guest, calls: await playWithNotes(world) };
  });
  vi.mocked(localWorld.runLocalWorld).mockImplementationOnce(withWorker(false));
  await serve(pack, async ({ origin, owner }) => {
    expect(await call(origin, `${calls}?after=1&limit=1`, owner.credential)).toMatchObject({
      calls: [{ sequence: 2, words: "redacted", wordLength: 11 }],
    });
    const read = (suffix: string) => call(origin, `/${answer.gameId}${suffix}`, token);
    const post = (op: string, body = {}) => call(origin, `/${answer.gameId}/${op}`, token, body);
    expect(await read("/score")).toEqual({ score: 1, maximumScore: 1 });
    expect(await read("/why-score")).toEqual({
      points: [{ cause: 7, event: { kind: "moved" } }],
    });
    const unknown = { code: "unknown-target", reason: "Try listening or feeling around here." };
    expect(await read("/journal")).toEqual({
      refusals: [
        { code: "no-exit", reason: "There is no such exit here." },
        { code: "not-held", reason: "You are not carrying that object." },
        { code: "same-object", reason: "Choose a different target." },
        unknown,
        unknown,
      ],
      journal: [
        {
          kind: "started",
          gameId: answer.gameId,
          guestId: answer.guestId,
          place: "Lighthouse hall",
        },
        ...[
          { kind: "listen" },
          { kind: "touch" },
          { kind: "pickup", objectId: "beacon.hammer" },
          { kind: "put", objectId: "beacon.hammer", containerId: "beacon.chest" },
        ].map((action) => ({ kind: "action", action, place: "Lighthouse hall" })),
        { kind: "start-over", place: "Lighthouse hall" },
        { kind: "action", action: north, place: "Chart gallery" },
        { kind: "point", cause: 7 },
      ],
    });
    expect(await read("")).toMatchObject({ turn: 1, score: 1, outcome: "won" });
    expect(await post("undo")).toEqual(answer);
    expect(await post("act", north)).toMatchObject({ turn: 1, outcome: "won" });
    expect(await post("restart")).toEqual(answer);
  });
}, 240_000);

it("saves a pack condition refusal without advancing the private game", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "private-world-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const reason = "The desk can only be marked in darkness.";
  await writeLighthouseGame(
    pack,
    { points: [], win: { kind: "moved", spaceId: "beacon.gallery" } },
    "cyclic",
    [{ entityId: "beacon.desk", state: "marked", dark: true, reason }],
  );
  await serve(pack, async ({ origin, owner }) => {
    const { answer, token } = await call(origin, "", undefined, {});
    const id = `/${answer.gameId}`;
    const refusal = { code: "state-condition", reason };
    const strike = { kind: "use", use: "strike", toolId: "beacon.hammer", targetId: "beacon.desk" };
    expect(await call(origin, `${id}/act`, token, strike)).toMatchObject({ turn: 0, refusal });
    expect((await call(origin, `${id}/journal`, token)).refusals).toEqual([refusal]);
    expect(await call(origin, `${id}/why?refusal=1`, owner.credential)).toEqual({
      refusal: { ...refusal, rule: "State change conditions" },
    });
  });
});

it("keeps the denying mobility policy visible only to the world owner", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "private-world-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await writeLighthouseGame(
    pack,
    { points: [], win: { kind: "moved", spaceId: "beacon.hall" } },
    "cyclic",
  );
  const bodies: string[] = [];
  const receiver = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) body += chunk;
    bodies.push(body);
    response.end("{}");
  });
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await receiver[Symbol.asyncDispose]();
  });
  vi.stubEnv(
    "TELEMETRY_OTLP_ENDPOINT",
    `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`,
  );
  const traceId = "1334567890abcdef1234567890abcdef";
  const worldId = await serve(pack, async ({ origin, owner, scope }) => {
    const { answer, token } = await call(origin, "", undefined, {});
    const id = `/${answer.gameId}`;
    const act = (action: object) => call(origin, `${id}/act`, token, action);
    const objectId = "beacon.hammer";
    const taken = await fetch(`${origin}/v1/private-games${id}/act`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        traceparent: `00-${traceId}-123456789abcdef0-01`,
      },
      body: JSON.stringify({ kind: "pickup", objectId }),
    });
    expect(taken.status).toBe(200);
    await taken.json();
    const model = {
      input: { privacyClass: "conversation", text: "Parse the action" },
      requestedModel: "client-model",
      servedModel: "client-model",
      feature: "parse",
      inputTokens: 2,
      outputTokens: 1,
      latencyMs: 3,
      firstTextMs: null,
    };
    const result = {
      answerBytes: 10,
      elapsedMs: 12,
      modelCalls: [0.0000015, null, 0.0000025].map((costUsd) => ({ ...model, costUsd })),
    };
    await call(origin, `${id}/calls/2/complete`, token, result);
    await call(origin, `${id}/calls/2/complete`, token, result, 409);
    await act({ kind: "move", exit: "north" });
    await act({ kind: "move", exit: "up" });
    const refusal = { code: "policy-denied", reason: "Visitors cannot drop carried objects here." };
    expect((await act({ kind: "drop", objectId })).refusal).toEqual(refusal);
    expect((await call(origin, `${id}/journal`, token)).refusals).toEqual([refusal]);
    for (const suffix of ["/why", "/why?refusal=1"])
      expect(await call(origin, id + suffix, token)).toEqual({ refusal });
    expect(await call(origin, `${id}/why`, owner.credential)).toEqual({
      refusal: {
        code: "policy-denied",
        reason: "Visitors cannot drop carried objects here under private-lantern-room@3.",
        rule: "Visitor action policy",
      },
    });
    return scope.worldId;
  });
  const metrics = bodies.flatMap(
    (body) => JSON.parse(body).resourceMetrics?.[0].scopeMetrics[0].metrics ?? [],
  );
  const world = { key: "clockgrove.world.id", value: { stringValue: worldId } };
  const points = (name: string) =>
    metrics.filter((metric) => metric.name === name).flatMap((metric) => metric.sum.dataPoints);
  expect(points("clockgrove.model.cost_microusd")).toMatchObject([
    { asInt: "5", attributes: [world] },
  ]);
  expect(points("clockgrove.model.calls")).toMatchObject(
    ["2", "1"].map((asInt) => ({
      asInt,
      attributes: [
        world,
        { key: "clockgrove.cost.unknown", value: { stringValue: String(asInt === "1") } },
      ],
    })),
  );
  expect(bodies.join("")).not.toContain("client-model");
  const starts = metrics.filter((metric) => metric.name === "clockgrove.games.started");
  expect(starts.map((metric) => metric.sum)).toMatchObject([
    {
      aggregationTemporality: 1,
      isMonotonic: true,
      dataPoints: [
        {
          asInt: "1",
          attributes: [{ key: "clockgrove.world.id", value: { stringValue: worldId } }],
        },
      ],
    },
  ]);
  const spans = bodies
    .filter((body) => body.includes(traceId))
    .map((body) => JSON.parse(body).resourceSpans[0].scopeSpans[0].spans[0]);
  expect(spans).toHaveLength(2);
  const request = spans.find((span) => span.name === "clockgrove.request");
  expect(request).toMatchObject({ traceId, parentSpanId: "123456789abcdef0" });
  expect(spans).toContainEqual(
    expect.objectContaining({
      name: "clockgrove.command",
      traceId,
      parentSpanId: request.spanId,
    }),
  );
  expect(bodies.join("")).not.toContain("beacon.hammer");
}, 240_000);

it("retains the journal and controls after a win fills 1024 events", async ({ onTestFinished }) => {
  const pack = await mkdtemp(join(tmpdir(), "private-world-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const when = { kind: "moved", spaceId: "beacon.gallery" };
  const points = Array.from({ length: 1022 }, (_, i) => ({ id: `award-${i}`, when }));
  await writeLighthouseGame(pack, { points, win: when }, "cyclic");
  await serve(pack, async ({ origin, owner }) => {
    const { answer, token } = await call(origin, "", undefined, {});
    const post = (op: string, body = {}) => call(origin, `/${answer.gameId}/${op}`, token, body);
    const north = { kind: "move", exit: "north" };
    expect(await post("act", north)).toMatchObject({ turn: 1, score: 1022, outcome: "won" });
    for (const op of ["undo", "start-over", "restart"]) expect(await post(op)).toEqual(answer);
    const read = (viewer: string) => call(origin, `/${answer.gameId}/journal`, viewer);
    const history = (awards: object[]) => ({
      refusals: [],
      journal: [
        {
          kind: "started",
          gameId: answer.gameId,
          guestId: answer.guestId,
          place: "Lighthouse hall",
        },
        { kind: "action", action: north, place: "Chart gallery" },
        ...awards,
        { kind: "undo", action: 2, place: "Lighthouse hall" },
        { kind: "start-over", place: "Lighthouse hall" },
        { kind: "start-over", place: "Lighthouse hall" },
      ],
    });
    expect(await read(token)).toEqual(history(points.map(() => ({ kind: "point", cause: 2 }))));
    expect(await read(owner.credential)).toEqual(
      history(points.map(({ id }) => ({ kind: "point", id, cause: 2 }))),
    );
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
    async ({ origin, player, owner, scope: world }) => {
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
      const denied = { error: "authorization_refused" };
      now = 10 * day;
      expect(await call(origin, `/${read.gameId}`, token)).toEqual(read);
      expect(await call(origin, `/${read.gameId}/score`, token)).toEqual({ score: 0 });
      expect(
        await call(origin, `/${acted.gameId}/act`, token, { kind: "move", exit: "north" }),
      ).toMatchObject({ turn: 1 });
      expect(await call(origin, `/${acted.gameId}/calls?after=1`, owner.credential)).toMatchObject({
        calls: [{ sequence: 2, outcome: "won", rule: "win", points: [] }],
      });
      const model = {
        requestedModel: "a",
        servedModel: "b",
        inputTokens: 12,
        outputTokens: 2,
        latencyMs: 15,
        firstTextMs: null,
        feature: "parse",
      };
      const modelCalls = [
        { ...model, costUsd: 0.000025 },
        { ...model, costUsd: null },
        { ...model, feature: "reply", costUsd: 0.000017 },
      ];
      const game = `/${acted.gameId}`;
      await call(origin, `${game}/calls/2/complete`, token, {
        answerBytes: 30,
        elapsedMs: 56,
        modelCalls: modelCalls.map((receipt) => ({
          ...receipt,
          input: { privacyClass: "conversation", text: receipt.feature },
        })),
      });
      const {
        calls: [record],
      } = await call(origin, `${game}/calls?after=1`, owner.credential);
      expect(record.modelCalls).toEqual(
        modelCalls.map((receipt, index) => ({ ...receipt, callId: `2.${index + 1}` })),
      );
      const total = {
        knownCostMicrousd: 42,
        calls: 3,
        unknownCalls: 1,
        lowerBound: true,
        inputTokens: 36,
        outputTokens: 6,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        reasoningTokens: 0,
      };
      const costs = {
        total,
        byActor: [{ actorId: null, ...total }],
        byFeature: [
          {
            ...total,
            feature: "parse",
            knownCostMicrousd: 25,
            calls: 2,
            inputTokens: 24,
            outputTokens: 4,
          },
          {
            ...total,
            feature: "reply",
            knownCostMicrousd: 17,
            calls: 1,
            unknownCalls: 0,
            lowerBound: false,
            inputTokens: 12,
            outputTokens: 2,
          },
        ],
      };
      await call(origin, `${game}/costs`, token, undefined, 403);
      expect(await call(origin, `${game}/costs`, owner.credential)).toEqual(costs);
      async function query(groupBy: string, fromMs = now) {
        const response = await fetch(`${origin}/v1/runtime/model-costs/query`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${owner.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ version: 1, ...world, fromMs, toMs: fromMs + 1, groupBy }),
        });
        expect(response.status).toBe(200);
        return response.json();
      }
      expect(await query("world")).toEqual(costs);
      expect(await query("day")).toEqual({ days: [{ day: "1970-01-11", ...costs }] });
      expect(await query("day", now - 1)).toEqual({ days: [] });
      expect(
        db
          .prepare(
            "SELECT game_id, decision FROM read_audit WHERE operation='costs' ORDER BY rowid",
          )
          .all(),
      ).toEqual([
        { game_id: acted.gameId, decision: "deny" },
        { game_id: acted.gameId, decision: "allow" },
        ...Array(3).fill({ game_id: null, decision: "allow" }),
      ]);
      const list = () => call(origin, "", owner.credential);
      await call(origin, "", undefined, undefined, 401);
      expect(await call(origin, "", token, undefined, 403)).toEqual({ error: "forbidden" });
      await call(origin, "?cursor=bad", owner.credential, undefined, 400);
      const page = await list();
      const guest = page.games[0].playerPseudonym;
      const member = page.games.find(
        (row: { gameId: string }) => row.gameId === signed.gameId,
      ).playerPseudonym;
      expect(guest).toMatch(/^[a-f0-9]{64}$/u);
      expect(guest).not.toBe(answer.guestId);
      expect(member).not.toBe(guest);
      expect(member).not.toBe(signed.guestId);
      expect(member).not.toBe(player.principalId);
      const active = [read.gameId, acted.gameId].sort().reverse();
      const idle = [answer.gameId, signed.gameId].sort().reverse();
      expect(page).toEqual({
        games: [...active, ...idle].map((gameId) => ({
          gameId,
          startedAtMs: 0,
          lastActiveAtMs: active.includes(gameId) ? now : 0,
          turn: gameId === acted.gameId ? 1 : 0,
          status: gameId === acted.gameId ? "won" : "playing",
          playerPseudonym: gameId === signed.gameId ? member : guest,
          cost:
            gameId === acted.gameId
              ? { knownCostMicrousd: 42, unknownCalls: 1 }
              : { knownCostMicrousd: 0, unknownCalls: 0 },
        })),
        nextCursor: null,
      });
      expect(
        db
          .prepare("SELECT game_id, decision FROM read_audit WHERE operation='list' ORDER BY rowid")
          .all(),
      ).toEqual(["deny", "deny", "deny", "allow"].map((decision) => ({ game_id: null, decision })));
      now = 13 * day + 23 * hour;
      const complete = `/${answer.gameId}/calls/1/complete`;
      const timing = { answerBytes: 48, elapsedMs: 11 };
      await call(origin, complete, token, timing);
      await call(origin, complete, token, timing, 409);
      // Owner inspection reveals the destination without renewing the player's lease.
      expect((await call(origin, `/${answer.gameId}`, owner.credential)).look.exits).toContainEqual(
        {
          name: "north",
          to: "beacon.gallery",
          destination: "Chart gallery",
        },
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
      await call(origin, `/${answer.gameId}/calls`, token, undefined, 403);
      now = 14 * day;
      expect(await call(origin, `/${answer.gameId}/calls`, token, undefined, 403)).toEqual({
        error: "forbidden",
      });
      stored(read.gameId, acted.gameId, signed.gameId);
      expect(calls.all(answer.gameId)).toEqual([]);
      expect(audit.all(answer.gameId)).toEqual([]);
      expect(
        db
          .prepare("SELECT decision FROM read_audit WHERE game_id=? AND operation='calls'")
          .all(answer.gameId),
      ).toEqual([{ decision: "deny" }, { decision: "deny" }]);
      expect(await call(origin, `/${answer.gameId}/journal`, token, undefined, 403)).toEqual(
        denied,
      );
      expect(await call(origin, `/${answer.gameId}/undo`, owner.credential, {}, 404)).toEqual({
        error: "unknown-game",
      });
      stored(read.gameId, acted.gameId, signed.gameId);
      expect(calls.all(answer.gameId)).toEqual([]);
      expect(audit.all(answer.gameId)).toEqual([]);
      now = 23 * day;
      expect(await call(origin, `/${read.gameId}`, token)).toEqual(read);
      expect(await call(origin, `/${acted.gameId}/undo`, token, {})).toEqual(acted);
      now = 364 * day;
      expect(await call(origin, `/${read.gameId}`, token, undefined, 403)).toEqual(denied);
      stored(signed.gameId);
      now = 365 * day;
      expect(await call(origin, `/${signed.gameId}`, player.credential, undefined, 403)).toEqual(
        denied,
      );
      stored();
      expect(await list()).toEqual({ games: [], nextCursor: null });
    },
    () => now,
  );
}, 240_000);
