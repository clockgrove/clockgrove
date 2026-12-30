// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 9
// test-claim: A deployed world plays its published private game to guests with its own origin's
//   tokens, keeps their games apart and across restarts, resumes a trusted program's guest over
//   /mcp, and serves none without a definition
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { decodePrivateGameAnswer } from "../../../packages/client/src/index.js";
import { createTestIssuer, TEST_ISSUER } from "../local/test-issuer.js";
import { bundleLocalWorker } from "../local/world.js";
import {
  localWorldSource,
  privateGameDefinition,
  serializePrivateGameDefinition,
} from "../local/world-pack.js";
import { installRuntimeClock, offsetClock } from "../src/clock.js";
import { PrivateGameHost, privateGameDefinitionKey } from "../src/hosted-private-games.js";
import { redactJournal } from "../src/private-game-view.js";
import { ADMITTED_HEADER, admitPrivateGameRequest } from "../src/request-admission.js";
import { guestGameProbe, privateGamesNotServed } from "./guest-game-probe.js";
import { objectStorage } from "./object-storage.js";

const require = createRequire(import.meta.url);
const runtimeRequire = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = runtimeRequire("miniflare");
type World = InstanceType<typeof Miniflare>;

const ENTRY = path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts");
// The pack the fixture world deploys to staging, whose visitor policy defines its private game.
const FIXTURE_WORLD = path.resolve(import.meta.dirname, "../../../worlds/fixture");
const opening = "Bring the light home.";
const note = (tool: string, words: string) =>
  Buffer.from(JSON.stringify({ tool, app: "text", version: "1", words })).toString("base64url");

let owner: string;
let script: string;
let definition: Uint8Array;
let digest: string;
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
  const { policy } = published.definition;
  definition = serializePrivateGameDefinition({
    ...published.definition,
    policy: { ...policy, opening, game: { ...policy.game, hints: { policy: "off" } } },
  });
  digest = createHash("sha256").update(definition).digest("hex");
  issuer = testIssuer;
  trusted = JSON.stringify([issuer.setting]);
}, 60_000);

afterAll(async () => {
  await Promise.all([...running].map((world) => world.dispose()));
  await rm(owner, { recursive: true, force: true });
});

/**
 * The hosted entry in workerd, as a deployed world binds it: `games: false` binds no game object,
 * `defined: false` is a Worker version that names no definition, `publish: false` leaves the bucket
 * as an earlier deploy left it.
 */
async function start(
  origin: string,
  persistence: string,
  {
    games = true,
    defined = true,
    publish = defined,
  }: { games?: boolean; defined?: boolean; publish?: boolean } = {},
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
      bindings: {
        RUNTIME_ORIGIN: origin,
        TRUSTED_ISSUERS: trusted,
        PROVIDER_ENVIRONMENT: "local",
        ...(defined && { PRIVATE_GAME_DEFINITION: digest }),
      },
    }),
  );
  running.add(world);
  await world.ready;
  // The deploy's publication: the serialized definition's bytes under their digest, nothing else.
  if (publish)
    await (await world.getR2Bucket("ASSETS_BUCKET")).put(
      privateGameDefinitionKey(digest),
      definition,
    );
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

/** One `/mcp` tool call by a program that plays for guests, on a connection of its own. */
async function asProgram(
  world: World,
  origin: string,
  credential: string,
  tool: string,
  args = {},
) {
  const mcp = new Client({ name: "program", version: "1.0.0" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { "Clockgrove-Program": credential } },
      fetch: async (url, init) => {
        const request = new Request(url, init);
        const response = await world.dispatchFetch(request.url, {
          method: request.method,
          headers: Object.fromEntries(request.headers),
          ...(request.method === "POST" && { body: await request.text() }),
        });
        return new Response(response.body, {
          status: response.status,
          headers: Object.fromEntries(response.headers),
        });
      },
    }),
  );
  const result = await mcp.callTool({ name: tool, arguments: args });
  await mcp.close();
  return JSON.parse((result.content as { text: string }[])[0]!.text);
}

it("serves a published private game to guests across restarts, and only on its own world", async () => {
  const [a, b] = ["https://world-a.example", "https://world-b.example"];
  let worldA = await start(a, "a");
  const [worldB, empty, unbound] = await Promise.all([
    start(b, "b"),
    start("https://empty.example", "empty", { defined: false, publish: true }),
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
  // An examination answers from the current view, by one sense, without spending a turn.
  const listen = { kind: "examine", sense: "listen" };
  const listened = await call(`${id}/act`, token, listen, 200, "examine");
  expect(decodePrivateGameAnswer(listened)).toMatchObject({
    turn,
    observation: expect.any(String),
  });
  expect(await call(`${id}/act`, token, { kind: "examine", objectId: "absent" }, 422)).toEqual({
    error: "unknown-id",
  });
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
  expect(await call(`${id}/hint`, token)).toEqual({ hint: null });
  expect(await call(`${id}/hint`, token, {}, 200, "hint")).toEqual({
    refusal: { code: "hints-off", reason: "Assists are off." },
  });
  expect(await call(`${id}/assists`, token, { enabled: true })).toEqual({ assists: true });
  expect(await call(`${id}/why`, token)).toEqual({ assists: true, refusal: refused.refusal });
  expect(await call(`${id}/hint`, token)).toEqual({ assists: true, hint: null });
  expect(await call(`${id}/hint`, token, {}, 200, "hint")).toEqual({
    assists: true,
    refusal: { code: "hints-off", reason: "Hints are off." },
  });
  const restarted = await call(`${id}/restart`, token, {}, 200, "restart");
  expect(restarted).toMatchObject({ turn: 0, outcome: "playing" });
  expect(await call(`${id}/start-over`, token, {}, 200, "again")).toEqual(restarted);
  // A try at an act no test of skill covers is the rules' refusal, never a server error.
  const tried = { kind: "try", result: "good", action: { kind: "touch" } };
  const untested = await call(`${id}/act`, token, tried, 200, "touch");
  expect(untested).toMatchObject({ turn: 0, refusal: { code: "no-skill-test" } });
  expect(decodePrivateGameAnswer(untested).refusal).not.toHaveProperty("unknownCode");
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
  expect(second.opening).toBe(opening);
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

  // A program of the world's trusted issuer, linked to no member, starts a guest's game.
  const programs = await asProgram(worldA, a, await issuer.mint("program"), "start_game");

  // The game outlives the Worker: a new process over the same storage resumes it.
  const before = await call(`${id}/journal`, token);
  await stop(worldA);
  worldA = await start(a, "a", { publish: false });
  expect(await client(worldA, a)(`${id}/journal`, token)).toEqual(before);
  const resume = async (subject: string) =>
    asProgram(worldA, a, await issuer.mint(subject), "resume_game", { gameId: programs.gameId });
  const resumed = await resume("program");
  expect(resumed.answer).toEqual(programs.answer);
  expect(decodeJwt(resumed.token)).toMatchObject({
    iss: `${a}/private-games`,
    sub: decodeJwt(programs.token).sub,
  });
  expect(await resume("another")).toMatchObject({ status: 403, error: "not-host" });
  // The paths the MCP adapter uses inside the world are no routes of it.
  const inside = await worldA.dispatchFetch(`${a}/internal/program-games`, {
    method: "POST",
    headers: { authorization: `Bearer ${await issuer.mint("program")}` },
    body: "{}",
  });
  expect(inside.ok).toBe(false);
}, 60_000);

it("retires a superseded definition's expired games at its alarm, with no request to it", async () => {
  const origin = "https://retired.example";
  let offset = 0;
  installRuntimeClock(offsetClock(() => offset));
  try {
    const storage = objectStorage();
    const host = new PrivateGameHost(
      { storage },
      {
        RUNTIME_ORIGIN: origin,
        ASSETS_BUCKET: {
          get: async (key) =>
            key === privateGameDefinitionKey(digest)
              ? { arrayBuffer: async () => new Uint8Array(definition).buffer }
              : null,
        },
        // A configured issuer that takes the guest issuer's name is not trusted, and breaks nothing.
        TRUSTED_ISSUERS: JSON.stringify([
          { kind: "shared-key", issuer: `${origin}/private-games`, audience: origin },
        ]),
      },
    );
    const probe = await guestGameProbe(origin, (url, init) => {
      const headers = new Headers(init.headers);
      headers.set("clockgrove-private-game-digest", digest);
      return host.fetch(new Request(url, { ...init, headers }));
    });
    expect(probe.identity.issuer).toBe(`${origin}/private-games`);
    const games = () => storage.db.prepare("SELECT count(*) AS n FROM games").get()?.n;
    const calls = () => storage.db.prepare("SELECT count(*) AS n FROM game_calls").get()?.n;
    expect([games(), calls()]).toEqual([1, 2]);
    // A guest game lasts 14 days from its last action. The alarm the start set fires early, keeps
    // the game the action refreshed, and waits for its new expiry.
    const expiry = Number(storage.db.prepare("SELECT expires_at AS at FROM games").get()?.at);
    expect(await storage.getAlarm()).toBeLessThan(expiry);
    await host.alarm();
    expect([games(), await storage.getAlarm()]).toEqual([1, expiry]);
    // The next deploy names another definition, so no request reaches this object again.
    offset = 15 * 24 * 3_600_000;
    await host.alarm();
    expect([games(), calls()]).toEqual([0, 0]);
  } finally {
    installRuntimeClock(undefined);
  }
});

it("answers a feed wait whose wakes all come back empty by its arrival deadline", async () => {
  const origin = "https://deadline.example";
  // The test's controlled clock: each storage statement costs `step` of it while `slow` is set, and
  // the machine's own speed costs nothing.
  const realTimeout = setTimeout;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let offset = 0;
  let slow = false;
  const step = 5;
  installRuntimeClock(offsetClock(() => offset));
  const clock = () => Date.now() + offset;
  try {
    const storage = objectStorage();
    const exec = storage.sql.exec;
    storage.sql.exec = (query: string, ...bindings: unknown[]) => {
      if (slow) offset += step;
      return exec(query, ...bindings);
    };
    const host = new PrivateGameHost(
      { storage },
      {
        RUNTIME_ORIGIN: origin,
        ASSETS_BUCKET: {
          get: async (key) =>
            key === privateGameDefinitionKey(digest)
              ? { arrayBuffer: async () => new Uint8Array(definition).buffer }
              : null,
        },
        TRUSTED_ISSUERS: "[]",
      },
    );
    const fetcher = (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set("clockgrove-private-game-digest", digest);
      return host.fetch(new Request(url, { ...init, headers }));
    };
    const { gameId, token } = await guestGameProbe(origin, fetcher);
    const send = async (route: string, body?: object) => {
      const response = await fetcher(`${origin}/v1/private-games/${gameId}${route}`, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Bearer ${token}`, "Clockgrove-Call": note("look", "Look") },
        ...(body && { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    // One read's processing on the controlled clock.
    slow = true;
    let before = clock();
    expect((await send("/perceptions?after=0")).body).toEqual({ perceptions: [] });
    const processing = clock() - before;
    expect(processing).toBeGreaterThan(0);

    // Every wake is a refused turn, which leaves the feed empty.
    const waitMs = 1000;
    before = clock();
    let answered: object | undefined;
    const quiet = send(`/perceptions?after=0&waitMs=${waitMs}`).then(({ body }) => {
      answered = body;
    });
    let wakes = 0;
    // To its deadline plus one retry's processing, ending on a wake; then the clock stands still.
    for (; clock() - before < waitMs + processing; wakes++) {
      await vi.advanceTimersByTimeAsync(30);
      await send("/act", { kind: "move", exit: "nowhere" });
    }
    expect(wakes).toBeGreaterThan(1);
    // However long the machine takes over it, the answer needs no more of the clock. Real timers
    // give it that long; a wait that restarted its deadline is still open after it.
    await Promise.race([quiet, new Promise((resolve) => realTimeout(resolve, 4_000))]);
    expect(answered).toEqual({ perceptions: [] });
  } finally {
    vi.useRealTimers();
    installRuntimeClock(undefined);
  }
});

it("charges each guest behind one server its own request budget, verified in the game's object", async () => {
  const origin = "https://guests.example";
  const keys: string[] = [];
  const limit = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: true }) };
  const host = new PrivateGameHost(
    { storage: objectStorage() },
    {
      RUNTIME_ORIGIN: origin,
      ASSETS_BUCKET: {
        get: async (key) =>
          key === privateGameDefinitionKey(digest)
            ? { arrayBuffer: async () => new Uint8Array(definition).buffer }
            : null,
      },
      REQUEST_LIMIT: limit,
    },
  );
  // The entry's path: the world's trusted issuers accept no guest token (the guest issuer's key
  // stays in the object), then the object is reached with the definition's digest. Every request
  // comes from one hosted server's address.
  const viaEntry = async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", "203.0.113.7");
    const admitted = await admitPrivateGameRequest(
      new Request(url, { ...init, headers }),
      { RUNTIME_ORIGIN: origin, REQUEST_LIMIT: limit },
      async () => {
        throw new Error("not a trusted issuer's token");
      },
    );
    if (admitted instanceof Response) return admitted;
    admitted.headers.set("clockgrove-private-game-digest", digest);
    return host.fetch(admitted);
  };
  const [a, b] = [await guestGameProbe(origin, viaEntry), await guestGameProbe(origin, viaEntry)];
  expect(a.identity.subject).not.toBe(b.identity.subject);
  const ip = `${origin} ip:203.0.113.7`;
  const guest = (subject: string) => `${origin} sub:${origin}/private-games ${subject}`;
  expect(keys).toContain(guest(a.identity.subject));
  expect(keys).toContain(guest(b.identity.subject));
  expect(
    keys.every((key) => [ip, guest(a.identity.subject), guest(b.identity.subject)].includes(key)),
  ).toBe(true);
  // A token the game did not sign is charged to the address, even with a forged entry mark.
  keys.length = 0;
  await viaEntry(`${origin}/v1/private-games/none/journal`, {
    headers: { authorization: "Bearer not-a-guest-token", [ADMITTED_HEADER]: "1" },
  });
  expect(keys).toEqual([ip]);
});

it("redacts a journaled referee description, a refused one's cancellation kept, for readers without conversation", () => {
  const cancel = {
    kind: "action",
    action: { kind: "referee", action: "pray to the lantern" },
    event: { kind: "expedition", command: "cancel" },
  } as unknown as Parameters<typeof redactJournal>[0][number];
  expect(redactJournal([cancel])).toEqual([
    {
      kind: "action",
      action: { kind: "referee", action: "redacted" },
      event: { kind: "expedition", command: "cancel" },
    },
  ]);
});
