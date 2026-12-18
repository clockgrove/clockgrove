import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { TEST_ISSUER } from "../local/test-issuer.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const browser = "https://play.example";

async function serve<T>(pack: string, play: (line: LocalWorldReady) => Promise<T>) {
  const stop = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<LocalWorldReady>();
  const running = runLocalWorld(
    {
      pack,
      clientOrigins: [browser],
      privateGameDirectory: join(pack, "state"),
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
  const { answer, token } = await serve(pack, async ({ origin, player }) => {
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
    return guest;
  });
  await serve(pack, async ({ origin }) => {
    const read = (suffix: string) => call(origin, `/${answer.gameId}${suffix}`, token);
    const post = (op: string, body = {}) => call(origin, `/${answer.gameId}/${op}`, token, body);
    expect(await read("/score")).toEqual({ score: 1 });
    expect(await read("/why-score")).toEqual({ points: [{ id: "charts", cause: 7, event: when }] });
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
  });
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
