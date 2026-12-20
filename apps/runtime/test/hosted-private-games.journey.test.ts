import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestIssuer, TEST_ISSUER } from "../local/test-issuer.js";
import { bundleLocalWorker } from "../local/world.js";
import {
  localWorldSource,
  privateGameDefinition,
  serializePrivateGameDefinition,
} from "../local/world-pack.js";
import { guestGameProbe, privateGamesNotServed } from "./guest-game-probe.js";

const require = createRequire(import.meta.url);
const runtimeRequire = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = runtimeRequire("miniflare");
type World = InstanceType<typeof Miniflare>;

const ENTRY = path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts");
// The pack the fixture world deploys to staging, whose visitor policy defines its private game.
const FIXTURE_WORLD = path.resolve(import.meta.dirname, "../../../worlds/fixture");
const DEFINITION_KEY = "private-games/definition.json";
const note = (tool: string, words: string) =>
  Buffer.from(JSON.stringify({ tool, app: "text", version: "1", words })).toString("base64url");

let owner: string;
let script: string;
let definition: Uint8Array;
let trusted: string;
let issuer: Awaited<ReturnType<typeof createTestIssuer>>;
const running = new Set<World>();

beforeAll(async () => {
  owner = await mkdtemp(path.join(tmpdir(), "hosted-private-games-"));
  const [bundled, published, testIssuer] = await Promise.all([
    bundleLocalWorker(owner, ENTRY),
    localWorldSource(FIXTURE_WORLD).then((source) => privateGameDefinition(source)),
    createTestIssuer(),
  ]);
  if (!published) throw new Error("the fixture world defines no private game");
  script = bundled;
  definition = serializePrivateGameDefinition(published.definition);
  issuer = testIssuer;
  trusted = JSON.stringify([issuer.setting]);
}, 60_000);

afterAll(async () => {
  await Promise.all([...running].map((world) => world.dispose()));
  await rm(owner, { recursive: true, force: true });
});

/** The hosted entry in workerd, as a deployed world binds it; `games: false` binds no game object. */
async function start(
  origin: string,
  persistence: string,
  { games = true, publish = true } = {},
): Promise<World> {
  const world = new Miniflare(
    convertV4MiniflareOptions({
      name: "hosted-private-games",
      host: "127.0.0.1",
      rootPath: owner,
      modulesRoot: path.dirname(script),
      modules: true,
      scriptPath: script,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      resourcePersistencePath: path.join(owner, persistence),
      cf: false,
      ...(games && {
        durableObjects: { PRIVATE_GAME_DO: { className: "PrivateGameDO", useSQLite: true } },
      }),
      r2Buckets: ["ASSETS_BUCKET"],
      bindings: { RUNTIME_ORIGIN: origin, TRUSTED_ISSUERS: trusted, PROVIDER_ENVIRONMENT: "local" },
    }),
  );
  running.add(world);
  await world.ready;
  // The deploy's publication: the serialized definition's bytes, nothing else.
  if (publish) await (await world.getR2Bucket("ASSETS_BUCKET")).put(DEFINITION_KEY, definition);
  return world;
}

async function stop(world: World) {
  running.delete(world);
  await world.dispose();
}

const fetcher = (world: World) => (url: string, init: RequestInit) =>
  world.dispatchFetch(url, init) as unknown as Promise<Response>;

function client(world: World, origin: string) {
  return async (route: string, token?: string, body?: object, status = 200, tool?: string) => {
    const response = await world.dispatchFetch(`${origin}/v1/private-games${route}`, {
      method: body ? "POST" : "GET",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(tool ? { "Clockgrove-Call": note(tool, tool) } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    expect(response.status, text).toBe(status);
    lastSequence = response.headers.get("clockgrove-call-sequence");
    return JSON.parse(text);
  };
}
let lastSequence: string | null = null;

it("serves a published private game to guests across restarts, and only on its own world", async () => {
  const [a, b] = ["https://world-a.example", "https://world-b.example"];
  let worldA = await start(a, "a");
  const [worldB, empty, unbound] = await Promise.all([
    start(b, "b"),
    start("https://empty.example", "empty", { publish: false }),
    start("https://unbound.example", "unbound", { games: false }),
  ]);

  // The world deploy's cloud check step, then the guest's token: this world's origin, never local.
  const probe = await guestGameProbe(a, fetcher(worldA));
  const claims = decodeJwt(probe.token);
  expect(claims).toMatchObject({ iss: `${a}/private-games`, aud: a });
  expect(probe.identity.issuer).toBe(`${a}/private-games`);
  expect(JSON.stringify(claims)).not.toContain("clockgrove-local");
  const { token } = probe;
  const call = client(worldA, a);
  const id = `/${probe.gameId}`;

  // The world's own trusted issuer still verifies its players.
  const player = await call("", await issuer.mint("hosted-player"), {}, 200, "begin");
  expect(player.identity).toEqual({ issuer: TEST_ISSUER, subject: "hosted-player" });
  expect(player).not.toHaveProperty("token");

  // The local world's player routes and answers.
  const turn = probe.act.turn;
  expect(await call(id, token)).toMatchObject({ gameId: probe.gameId, turn });
  expect(await call(`${id}/act`, token, { kind: "touch" }, 200, "touch")).toMatchObject({
    turn: turn + 1,
  });
  const undone = await call(`${id}/undo`, token, {}, 200, "undo");
  expect(undone).toMatchObject({ turn });
  const refused = await call(`${id}/act`, token, { kind: "move", exit: "up" }, 200, "walk");
  expect(refused).toMatchObject({ turn, refusal: { code: expect.any(String) } });
  const why = await call(`${id}/why`, token);
  expect(why.refusal).toEqual(refused.refusal);
  expect((await call(`${id}/why?event=1`, token)).event).toMatchObject({ kind: "started" });
  await call(`${id}/why?event=999`, token, undefined, 404);
  expect(await call(`${id}/score`, token)).toMatchObject({ score: expect.any(Number) });
  expect(await call(`${id}/why-score`, token)).toMatchObject({ points: expect.any(Array) });
  const journal = await call(`${id}/journal`, token);
  const kinds = journal.journal.map((event: { kind: string }) => event.kind);
  expect(kinds[0]).toBe("started");
  expect(kinds.at(-1)).toBe("undo");
  expect(journal.refusals).toEqual([refused.refusal]);
  expect((await call(`${id}/recap`, token)).journal).toHaveLength(kinds.length);
  expect(await call(`${id}/hint`, token)).toHaveProperty("hint");
  await call(`${id}/hint`, token, {}, 200, "hint");
  const restarted = await call(`${id}/restart`, token, {}, 200, "restart");
  expect(restarted).toMatchObject({ turn: 0, outcome: "playing" });
  expect(await call(`${id}/start-over`, token, {}, 200, "again")).toEqual(restarted);
  await call(`${id}/calls`, token, {}, 200, "parse");
  const sequence = Number(lastSequence);
  expect(sequence).toBeGreaterThan(1);
  const completion = {
    answerBytes: 28,
    elapsedMs: 21,
    modelCalls: [
      {
        feature: "parse",
        requestedModel: "a",
        servedModel: "b",
        inputTokens: 12,
        outputTokens: 2,
        costUsd: null,
        latencyMs: 15,
        firstTextMs: 10,
        input: { privacyClass: "conversation", text: "Parse: listen" },
      },
    ],
  };
  expect(await call(`${id}/calls/${sequence}/complete`, token, completion)).toEqual({ sequence });
  await call(`${id}/calls/${sequence}/complete`, token, completion, 409);

  // Owner-only routes are not hosted; a second guest never sees the first guest's game.
  expect(await call("", token, undefined, 501)).toMatchObject({ error: "owner-route-not-hosted" });
  expect(await call(`${id}/calls`, token, undefined, 501)).toMatchObject({
    error: "owner-route-not-hosted",
  });
  const second = await call("", undefined, {}, 200, "begin");
  // As on the local world, a read of another's game is refused and a write finds no game.
  expect(await call(id, second.token, undefined, 403)).toEqual({ error: "authorization_refused" });
  expect(await call(`${id}/act`, second.token, { kind: "listen" }, 404, "listen")).toEqual({
    error: "unknown-game",
  });

  // Another deployed world refuses this world's guest; worlds without a definition serve none.
  expect(await client(worldB, b)(id, token, undefined, 401)).toMatchObject({
    error: "invalid-token",
  });
  await Promise.all([
    privateGamesNotServed("https://empty.example", fetcher(empty)),
    privateGamesNotServed("https://unbound.example", fetcher(unbound)),
  ]);

  // The game outlives the Worker: a new process over the same storage resumes it.
  const before = await call(`${id}/journal`, token);
  await stop(worldA);
  worldA = await start(a, "a", { publish: false });
  expect(await client(worldA, a)(`${id}/journal`, token)).toEqual(before);
}, 60_000);
