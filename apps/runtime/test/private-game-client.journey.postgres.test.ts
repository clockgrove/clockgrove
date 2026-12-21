import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  lighthouseSource,
  writeLighthouseGame,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const run = promisify(execFile);
const parent = "00-11223344556677889900aabbccddeeff-0123456789abcdef-01";
const player = `
import { ApiRefusal, PrivateGameClient, WorldClient, playPrivateGameTurn } from "@clockgrove/client";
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
const { answer, token, opening } = await client.start();
const game = [answer.gameId, token];
const other = await client.start();
const owner = await credential();
const before = await client.list(owner);
const refused = await client.act(...game, { kind: "move", exit: "up" });
const why = await client.why(...game);
const note = { app: "text", version: "1" };
const unknown = await client.recordCall(...game, { ...note, tool: "parse", words: " 🐝?" });
const parsed = await client.completeCall(...game, unknown.sequence, {
  answerBytes: 28, elapsedMs: 21.5,
  modelCalls: [{
    feature: "parse", requestedModel: "a", servedModel: "b",
    inputTokens: 12, outputTokens: 2, costUsd: null, latencyMs: 15, firstTextMs: 10,
    input: { privacyClass: "conversation", text: "Parse: 🐝?" }
  }]
});
const won = await client.act(...game, { kind: "move", exit: "north" }, {
  call: { ...note, tool: "walk", words: "Go north" }
});
const walked = await client.completeCall(...game, won.callSequence, { answerBytes: 10, elapsedMs: 3 });
const page = await client.calls(answer.gameId, owner, { after: 3, limit: 1 });
const next = await client.calls(answer.gameId, owner, { after: page.calls[0].sequence });
const missing = await client.whyEvent(...game, 999).catch(async error => [
  error instanceof ApiRefusal, error.status, error.reason,
  await client.completeCall(...game, error.callSequence, { answerBytes: 13, elapsedMs: 2 })
]);
const forbidden = await client.calls(...game).catch(error => [error instanceof ApiRefusal, error.status, error.reason]);
const all = await client.list(owner);
const first = await client.list(owner, { limit: 1 });
const last = await client.list(owner, { limit: 1, cursor: first.nextCursor });
const denied = await client.list(token).catch(({ status, reason }) => [status, reason]);
const { score, maximumScore, rank } = await client.score(...game);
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
const {calls} = await client.calls(gameId, owner, { after: 1 });
console.log(JSON.stringify({
  lost, receipts: calls.map(c => [c.sequence, c.outcome, c.modelCalls.map(m => m.callId)]),
  ids: [answer.gameId, other.answer.gameId],
  before: before.games.map(game => game.gameId),
  all, first, last, denied,
  callTraces: [unknown.traceId, won.traceId],
  completed: [parsed, walked], page, next, missing, forbidden,
  parents, traces: [supplied.traceId, generated.traceId],
  start: [opening, answer.turn, answer.outcome], refusal: [refused.turn, why.refusal, past.refusal], event,
  result: [won.turn, won.outcome, won.score, won.maximumScore, won.rank, current.turn],
  standing: { score, maximumScore, rank }, points,
  history: journal.map(entry => entry.kind), resets: [undo.turn, over.turn, restart.turn]
}));
`;

// Packs @clockgrove/client as it is published and installs it beside the scripts under `work`.
async function installPackedClient(work: string) {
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
}

const lightPlayer = `
import { PrivateGameClient, decodePrivateGameLight } from "@clockgrove/client";
const client = new PrivateGameClient(process.argv[2]);
const { answer, token } = await client.start();
const game = [answer.gameId, token];
const seen = (a) => [a.look.name, decodePrivateGameLight(a.light), a.refusal?.code ?? null];
const hammer = "beacon.hammer";
await client.act(...game, { kind: "pickup", objectId: hammer });
await client.act(...game, { kind: "light", target: hammer });
const carried = seen(await client.act(...game, { kind: "move", exit: "north" }));
const resumed = seen(await client.current(...game));
const out = seen(await client.act(...game, { kind: "extinguish", target: hammer }));
console.log(JSON.stringify({ start: seen(answer), carried, resumed, out, after: seen(await client.current(...game)) }));
`;

it("answers daylight, lantern and dark on /v1/private-games through the packed client", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "game-light-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "lighthouse");
  // The hall stays lit; the gallery north of it is dark, and the hammer is a light the player carries.
  const { manifest, resources } = await lighthouseSource((policy) => ({
    ...policy,
    game: { points: [{ id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } }] },
    spaces: policy.spaces.map((space) => ({ ...space, dark: space.id === "beacon.gallery" })),
    entities: policy.entities.map((item) =>
      item.id === "beacon.hammer" ? { ...item, light: true } : item,
    ),
  }));
  for (const [name, bytes] of Object.entries(resources)) {
    const file = join(pack, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(join(pack, "manifest.json"), encodeResource(manifest));
  await installPackedClient(work);
  const script = join(work, "light.mjs");
  await writeFile(script, lightPlayer);

  const ready = Promise.withResolvers<LocalWorldReady>();
  const stop = Promise.withResolvers<void>();
  const running = runLocalWorld(
    { pack, port: 0, privateGameDirectory: join(work, "state"), sessionMs: 5 * 60_000 },
    ready.resolve,
    stop.promise,
  );
  try {
    const world = await Promise.race([ready.promise, running]);
    if (!world) throw new Error("Local world stopped before ready");
    const { stdout } = await run(process.execPath, [script, world.origin], { cwd: work });
    expect(JSON.parse(stdout)).toEqual({
      start: ["Lighthouse hall", "daylight", null],
      carried: ["Chart gallery", "lantern", null],
      resumed: ["Chart gallery", "lantern", null],
      out: ["Darkness", "dark", null],
      after: ["Darkness", "dark", null],
    });
  } finally {
    stop.resolve();
    await running;
  }
}, 240_000);

it("wins the local lighthouse game using only the packed client", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "game-client-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "lighthouse");
  const when = { kind: "moved", spaceId: "beacon.gallery" };
  await writeLighthouseGame(
    pack,
    {
      points: [{ id: "charts", when, value: 4 }],
      maximumScore: 6,
      ranks: [{ score: 3, title: "Navigator" }],
      win: { points: ["charts"] },
    },
    "cyclic",
    undefined,
    "Bring the charts home.",
  );
  await installPackedClient(work);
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
      callTraces,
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
    expect(callTraces).toEqual([
      expect.stringMatching(/^[a-f0-9]{32}$/u),
      expect.stringMatching(/^[a-f0-9]{32}$/u),
    ]);
    expect(callTraces[0]).not.toBe(callTraces[1]);
    expect(output).toEqual({
      lost: "lost action response",
      receipts: [
        [2, "won", ["2.1"]],
        [3, "ok", []],
      ],
      completed: [{ sequence: 4 }, { sequence: 5 }],
      missing: [true, 404, "unknown-event", { sequence: 6 }],
      forbidden: [true, 403, "forbidden"],
      page: {
        calls: [
          {
            sequence: 4,
            traceId: callTraces[0],
            app: "text",
            version: "1",
            tool: "parse",
            words: " 🐝?",
            wordLength: 4,
            outcome: "not-understood",
            commandId: null,
            journalPosition: null,
            rule: null,
            points: [],
            answerBytes: 28,
            elapsedMs: 21.5,
            modelCalls: [
              {
                callId: "4.1",
                feature: "parse",
                requestedModel: "a",
                servedModel: "b",
                inputTokens: 12,
                outputTokens: 2,
                costUsd: null,
                latencyMs: 15,
                firstTextMs: 10,
              },
            ],
          },
        ],
      },
      next: {
        calls: [
          {
            sequence: 5,
            traceId: callTraces[1],
            app: "text",
            version: "1",
            tool: "walk",
            words: "Go north",
            wordLength: 8,
            outcome: "won",
            commandId: "2",
            journalPosition: 2,
            rule: null,
            points: ["charts"],
            answerBytes: 10,
            elapsedMs: 3,
            modelCalls: [],
          },
        ],
      },
      parents: [parent, generated],
      traces,
      start: ["Bring the charts home.", 0, "playing"],
      refusal: [
        0,
        { code: "no-exit", reason: "There is no such exit here." },
        { code: "no-exit", reason: "There is no such exit here." },
      ],
      event: {
        event: { kind: "point", cause: 2 },
        cause: { kind: "action", action: { kind: "move", exit: "north" }, place: "Chart gallery" },
      },
      result: [1, "won", 4, 6, "Navigator", 1],
      standing: { score: 4, maximumScore: 6, rank: "Navigator" },
      points: [{ cause: 2, event: { kind: "moved" } }],
      history: ["started", "action", "point"],
      resets: [0, 0, 0],
    });
  } finally {
    stop.resolve();
    await running;
  }
}, 240_000);
