import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const run = promisify(execFile);
const parent = "00-11223344556677889900aabbccddeeff-0123456789abcdef-01";
const player = `
import { PrivateGameClient, WorldClient, playPrivateGameTurn } from "@clockgrove/client";
const parents = [];
const world = new WorldClient(process.argv[2], {
  fetch(input, init) {
    const request = new Request(input, init);
    parents.push(request.headers.get("traceparent"));
    return fetch(request);
  }
});
const credential = async () => process.env.LOCAL_OWNER;
const { signal } = new AbortController();
const supplied = await world.readDirectory(credential, signal, { traceparent: "${parent}" });
const generated = await world.readDirectory(credential, signal);
const client = new PrivateGameClient(process.argv[2]);
const { answer, token } = await client.start();
const game = [answer.gameId, token];
const other = await client.start();
const owner = await credential();
const before = await client.list(owner);
const refused = await client.act(...game, { kind: "move", exit: "up" });
const why = await client.why(...game);
const won = await client.act(...game, { kind: "move", exit: "north" });
const all = await client.list(owner);
const first = await client.list(owner, { limit: 1 });
const last = await client.list(owner, { limit: 1, cursor: first.nextCursor });
const denied = await client.list(token).catch(({ status, reason }) => [status, reason]);
const { score } = await client.score(...game);
const { points } = await client.whyScore(...game);
const { journal } = await client.journal(...game);
const event = await client.whyEvent(...game, 3);
const past = await client.whyRefusal(...game, 1);
const current = await client.current(...game);
const undo = await client.undo(...game);
const over = await client.startOver(...game);
const restart = await client.restart(...game);
const gameId = other.answer.gameId;
const lost = await playPrivateGameTurn({
  origin: process.argv[2], gameId, token: other.token,
  note: {tool: "move", app: "text", version: "1", words: "north"},
  async decide(call) {
    return call({feature: "decision", requestedModel: "fixture", privacyClass: "conversation",
      request: {exit: "north"}, execute: async () => ({
        servedModel: "fixture", inputTokens: 2, outputTokens: 1,
        costUsd: null, latencyMs: 1, firstTextMs: null, value: {kind: "move", exit: "north"}
      })});
  },
  async answer() { throw new Error("unexpected answer"); },
  async fetch(url, init) {
    const response = await fetch(url, init);
    if (new URL(url).pathname.endsWith("/act") && response.ok) {
      await response.text();
      await client.current(gameId, other.token);
      throw new Error("lost action response");
    }
    return response;
  }
}).catch(error => error.message);
const page = await fetch(process.argv[2] + "/v1/private-games/" + gameId + "/calls?after=1",
  {headers: {authorization: "Bearer " + owner}});
const {calls} = await page.json();
console.log(JSON.stringify({
  lost, receipts: calls.map(c => [c.sequence, c.outcome, c.modelCalls.map(m => m.callId)]),
  ids: [answer.gameId, other.answer.gameId],
  before: before.games.map(game => game.gameId),
  all, first, last, denied,
  parents, traces: [supplied.traceId, generated.traceId],
  start: [answer.turn, answer.outcome], refusal: [refused.turn, why.refusal, past.refusal], event,
  result: [won.turn, won.outcome, score, current.turn], points,
  history: journal.map(entry => entry.kind), resets: [undo.turn, over.turn, restart.turn]
}));
`;

it("wins the local lighthouse game using only the packed client", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "game-client-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "lighthouse");
  const when = { kind: "moved", spaceId: "beacon.gallery" };
  await writeLighthouseGame(
    pack,
    { points: [{ id: "charts", when }], win: { points: ["charts"] } },
    "cyclic",
  );
  const build = fileURLToPath(
    new URL("../../../packages/client/release/pack.mjs", import.meta.url),
  );
  const { stdout } = await run(process.execPath, [build, join(work, "out")]);
  const installed = join(work, "node_modules/@clockgrove/client");
  await mkdir(installed, { recursive: true });
  await run("tar", [
    "-xzf",
    stdout.trim().split("\n").at(-1)!,
    "--strip-components=1",
    "-C",
    installed,
  ]);
  const script = join(work, "play.mjs");
  await writeFile(script, player);

  const ready = Promise.withResolvers<LocalWorldReady>();
  const stop = Promise.withResolvers<void>();
  const observations: string[] = [];
  let now = 0;
  const running = runLocalWorld(
    {
      pack,
      port: 0,
      privateGameNow: () => ++now,
      privateGameDirectory: join(work, "state"),
      sessionMs: 5 * 60_000,
      onRuntimeLog(message) {
        if (message.includes("scene_observation_answered")) observations.push(message);
      },
    },
    ready.resolve,
    stop.promise,
  );
  try {
    const world = await Promise.race([ready.promise, running]);
    if (!world) throw new Error("Local world stopped before ready");
    const result = await run(process.execPath, [script, world.origin], {
      cwd: work,
      env: { ...process.env, LOCAL_OWNER: world.owner.credential },
    });
    const {
      ids: [played, other],
      before,
      all,
      first,
      last,
      denied,
      ...output
    } = JSON.parse(result.stdout);
    expect(before).toEqual([other, played]);
    expect(all.nextCursor).toBeNull();
    expect(all.games).toMatchObject([
      { gameId: played, turn: 1, status: "won" },
      { gameId: other, turn: 0, status: "playing" },
    ]);
    expect(first).toEqual({ games: [all.games[0]], nextCursor: expect.any(String) });
    expect(last).toEqual({ games: [all.games[1]], nextCursor: null });
    expect(denied).toEqual([403, "forbidden"]);
    const generated = output.parents[1];
    expect(generated).toMatch(/^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-00$/u);
    const traces = [parent.slice(3, 35), generated.slice(3, 35)];
    expect(traces[1]).not.toBe(traces[0]);
    expect(
      observations.map((line) => /traceId["']?:\s*["']([0-9a-f]{32})["']/u.exec(line)?.[1]),
    ).toEqual(traces);
    expect(output).toEqual({
      lost: "lost action response",
      receipts: [
        [2, "won", ["2.1"]],
        [3, "ok", []],
      ],
      parents: [parent, generated],
      traces,
      start: [0, "playing"],
      refusal: [
        0,
        { code: "no-exit", reason: "There is no such exit here." },
        { code: "no-exit", reason: "There is no such exit here." },
      ],
      event: {
        event: { kind: "point", cause: 2 },
        cause: { kind: "action", action: { kind: "move", exit: "north" }, place: "Chart gallery" },
      },
      result: [1, "won", 1, 1],
      points: [{ cause: 2, event: { kind: "moved" } }],
      history: ["started", "action", "point"],
      resets: [0, 0, 0],
    });
  } finally {
    stop.resolve();
    await running;
  }
}, 240_000);
