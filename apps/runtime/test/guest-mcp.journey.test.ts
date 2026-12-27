// test-tier: 0
// test-seconds: 3.3
// test-claim: Both guest protocols list world tools without a challenge and preserve owner routing.
//   A guest's unanswered command keeps its identity for shared_retry and its
//   outcome survives a failed observation. A lost sequence answer preserves earlier results.

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { base64url, decodeJwt } from "jose";
import { afterAll, beforeAll, expect, it } from "vitest";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { bundleLocalWorker } from "../local/world.js";
import {
  localWorldSource,
  privateGameDefinition,
  serializePrivateGameDefinition,
} from "../local/world-pack.js";
import { installRuntimeClock, offsetClock } from "../src/clock.js";
import { type GuestMcp, handleGuestMcpRequest } from "../src/guest-mcp.js";
import { privateGameDefinitionKey } from "../src/hosted-private-games.js";


const require = createRequire(import.meta.url);
const runtimeRequire = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = runtimeRequire("miniflare");
type World = InstanceType<typeof Miniflare>;
type Pin = "2026-07-28" | "2025-11-25";

const ENTRY = path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts");
const ORIGIN = "https://cave.example";
const APP = "https://app.example";

let owner: string;
let script: string;
interface Pack {
  readonly definition: Uint8Array;
  readonly digest: string;
}
let lighthouse: Pack;
const running = new Set<World>();

const pack = async (from: unknown): Promise<Pack> => {
  const published = await privateGameDefinition(from as never);
  if (!published) throw new Error("the pack defines no private game");
  const definition = serializePrivateGameDefinition(published.definition);
  return { definition, digest: createHash("sha256").update(definition).digest("hex") };
};

beforeAll(async () => {
  owner = await mkdtemp(path.join(tmpdir(), "guest-mcp-"));
  [script, lighthouse] = await Promise.all([
    bundleLocalWorker(owner, ENTRY),
    pack(await lighthouseSource((policy) => policy)),
  ]);
}, 60_000);

afterAll(async () => {
  await Promise.all([...running].map((world) => world.dispose()));
  await rm(owner, { recursive: true, force: true });
});

/** The hosted entry in workerd as a deployed world binds it; `games: false` serves no game. */
async function start(
  persistence: string,
  games = true,
  budget?: number,
  { definition, digest }: Pack = lighthouse,
): Promise<World> {
  const world = new Miniflare(
    convertV4MiniflareOptions({
      name: "guest-mcp",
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
      ...(budget !== undefined && {
        ratelimits: {
          REQUEST_LIMIT: { namespace_id: "1001", simple: { limit: budget, period: 60 } },
        },
      }),
      bindings: {
        RUNTIME_ORIGIN: ORIGIN,
        CLIENT_ORIGINS: JSON.stringify([APP]),
        TRUSTED_ISSUERS: "[]",
        PROVIDER_ENVIRONMENT: "local",
        ...(games && { PRIVATE_GAME_DEFINITION: digest }),
      },
    }),
  );
  running.add(world);
  await world.ready;
  if (games)
    await (await world.getR2Bucket("ASSETS_BUCKET")).put(
      privateGameDefinitionKey(digest),
      definition,
    );
  return world;
}

/** Every HTTP status the world answered and every challenge it sent, across all guests. */
const statuses: number[] = [];
const challenges: string[] = [];

/** An SDK client pinned to `pin` with no auth provider, its HTTP routed into the world. */
async function guest(world: World, pin: Pin, events?: EventsClientExtension) {
  const client = new Client(
    { name: "guest", version: "1.0.0" },
    // 2025-11-25 has no pin: the plain legacy handshake negotiates it.
    {
      ...(events && { extensions: [events] }),
      versionNegotiation: { mode: pin === "2025-11-25" ? "legacy" : { pin } },
    },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const response = await world.dispatchFetch(request.url, {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        ...(request.method === "POST" && { body: await request.text() }),
      });
      statuses.push(response.status);
      const challenge = response.headers.get("www-authenticate");
      if (challenge !== null) challenges.push(challenge);
      return new Response(response.body, {
        status: response.status,
        headers: Object.fromEntries(response.headers),
      });
    },
  });
  await client.connect(transport);
  expect(client.getNegotiatedProtocolVersion()).toBe(pin);
  return { client };
}
it("lists guest tools over the world's /mcp on both protocol versions", async () => {
  const [world, unbound] = await Promise.all([start("cave"), start("unbound", false)]);

  // Both protocol versions initialize, list only the guest tools and remain unchallenged.
  const a = await guest(world, "2026-07-28");
  const b = await guest(world, "2025-11-25");
  for (const player of [a, b]) {
    const { tools } = await player.client.listTools();
    const appTools = tools.filter(({ _meta }) => _meta?.ui !== undefined);
    expect(appTools.map(({ name }) => name).sort()).toEqual([
      "play_media_send",
      "shared_media_send",
    ]);
    for (const tool of appTools) expect(tool._meta?.ui).toEqual({ visibility: ["app"] });
    expect(
      tools
        .filter((tool) => !appTools.includes(tool))
        .map(({ name }) => name)
        .sort(),
    ).toEqual([
      "enter_world",
      "gazette",
      "invite_to_world",
      "make_pass",
      "news",
      "play_act",
      "play_games",
      "play_hint",
      "play_invite",
      "play_join",
      "play_leave",
      "play_look",
      "play_media",
      "play_media_delete",
      "play_notebook",
      "play_recap",
      "play_remove",
      "play_start",
      "play_undo",
      "play_why",
      ...[
        "ask",
        "attempt",
        "bring",
        "carry",
        "commons",
        "emote",
        "examine",
        "games",
        "go",
        "join",
        "leave",
        "look",
        "media",
        "media_bring",
        "media_delete",
        "media_search",
        "notebook",
        "open",
        "order",
        "play",
        "plot",
        "reply",
        "retry",
        "say",
        "sequence",
        "sleep",
        "stand",
        "talk",
        "tear",
        "try",
        "use",
        "wait",
        "whisper",
        "who_left",
        "write",
      ].map((tool) => `shared_${tool}`),
      "start_world",
      "use_pass",
    ]);
  }
  expect(statuses.length).toBeGreaterThan(0);
  expect(statuses.filter((status) => status === 401)).toEqual([]);
  expect(challenges).toEqual([]);
  await Promise.all([a.client.close(), b.client.close()]);

  // A browser client's preflight is answered, and a guest call carries its CORS headers.
  const preflight = await world.dispatchFetch(`${ORIGIN}/mcp`, {
    method: "OPTIONS",
    headers: { origin: APP, "access-control-request-method": "POST" },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe(APP);
  const listed = await world.dispatchFetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      origin: APP,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  expect(listed.status).toBe(200);
  expect(listed.headers.get("access-control-allow-origin")).toBe(APP);
  await listed.arrayBuffer();

  // An owner tool without a credential takes today's path, as on a world serving no games.
  const ownerCall = async (target: World) => {
    const response = await target.dispatchFetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "world_status", arguments: {} },
      }),
    });
    return {
      status: response.status,
      challenge: response.headers.get("www-authenticate"),
      body: await response.text(),
    };
  };
  const [served, today] = await Promise.all([ownerCall(world), ownerCall(unbound)]);
  expect(served).toEqual(today);
  // Neither world binds the owner's MCP backend, so today's path answers that it is unavailable.
  expect(served).toEqual({ status: 503, challenge: null, body: '{"error":"mcp_unavailable"}' });

  // With one request left in the caller's budget, the owner call spends it once and still gets
  // today's answer, not a 429 from charging the same request twice.
  const last = await start("last", true, 1);
  // Miniflare resets the budget on the wall-clock minute. Leave both calls in one window.
  const untilReset = 60_000 - (Date.now() % 60_000);
  if (untilReset < 2_000) await delay(untilReset + 1);
  expect(await ownerCall(last)).toEqual(served);
  expect((await ownerCall(last)).status).toBe(429);
}, 60_000);
const WORLD = "https://world.example";
const SCOPE = { tenantId: "tenant-1", worldId: "world-1", timelineId: "timeline-1", spaceId: "s" };

/**
 * A world whose runtime answers each command with the next status in `commands` (a 5xx as the
 * runtime's owner timeout does, then its receipt) and each look or perceptions read with
 * `observations`. A command applies on its first submission, whatever the answer, and its act is
 * reported by the next perceptions read only: the guest's feed checkpoint moves past it once.
 */
function sharedWorld(
  commands: number[],
  observations: number[],
  speech: string[] = [],
  arrival?: string,
  told: object = {},
  games: GuestMcp["games"] = async () => Response.json({ scope: SCOPE }),
) {
  const submitted: string[] = [];
  const reads: string[] = [];
  let unread: string[] = [];
  const guest: GuestMcp = {
    ownOrigin: WORLD,
    retrySecret: crypto.randomUUID(),
    games,
    runtime: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/v1/runtime/guests/join")
        return Response.json({ personaId: "persona-guest-0123456789abcdef" });
      if (path === "/v1/runtime/visitors/context")
        return Response.json({
          personaId: "persona-guest-0123456789abcdef",
          worldMembershipId: "membership-guest-1",
          routingEpoch: "1",
          authorityEpoch: "1",
          partitionRevision: "4",
        });
      if (path === "/v1/runtime/commands") {
        const bytes = await request.text();
        if (!submitted.includes(bytes)) unread.push("You said: Hello.");
        submitted.push(bytes);
        const status = commands.shift() ?? 200;
        if (status >= 500) return Response.json({ error: "owner_mailbox_timeout" }, { status });
        return Response.json(
          encodeCanonicalNode({
            value: { status: "committed", visitorSpaceId: arrival ?? "beacon.hall", ...told },
          }),
        );
      }
      reads.push(path);
      const status = observations.shift() ?? 200;
      if (status >= 500) return Response.json({ error: "database_unavailable" }, { status });
      if (path === "/v1/runtime/visitors/look")
        return Response.json({
          spaceId: "beacon.hall",
          name: "Lighthouse hall",
          exits: arrival
            ? [{ name: "south", destination: "Chart gallery", to: "beacon.gallery" }]
            : [],
          enterable: ["south"],
          people: [{ id: "persona-guest-abcdef", name: "Guest Robin" }],
        });
      const acted = unread;
      unread = [];
      return Response.json({ version: 1, perceived: speech.splice(0), acted });
    },
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const answer = await handleGuestMcpRequest(
      new Request(`${WORLD}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      guest,
    );
    if (!(answer instanceof Response)) throw new Error("handed back");
    const { result } = (await answer.json()) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    const value = JSON.parse(result.content[0]!.text) as Record<string, any>;
    return result.isError ? { refused: value } : value;
  };
  return { submitted, call, reads };
}

// Inject failures at the games binding while exercising the real MCP sequence and keyed handlers.
it("keeps earlier answers when a sequence loses a scope read or a receipt", async () => {
  for (const fault of ["scope", "check", "answer"]) {
    const { submitted, call } = sharedWorld([], [], [], undefined, {}, async (request) => {
      if (new URL(request.url).pathname !== "/internal/guest-actions") {
        if (fault === "scope" && submitted.length === 1) throw new Error("connection lost");
        return Response.json({ scope: SCOPE });
      }
      const { step } = (await request.json()) as { step: string };
      if (step === fault) return new Response(null, { status: step === "check" ? 401 : 503 });
      return Response.json({ state: "run", holder: "holder" });
    });
    const say = { tool: "shared_say", text: "Hello." };
    const second = fault === "scope" ? say : { ...say, key: "second" };
    const answer = await call("shared_sequence", {
      token: "guest-token",
      acts: [say, second, say],
    });
    expect(answer.results).toMatchObject([
      { position: 1, outcome: { status: "committed" } },
      {
        position: 2,
        outcome: {
          status: "pending",
          code: "action-unknown",
          reason: expect.stringContaining(fault === "scope" ? "twice" : "same key"),
        },
      },
      { position: 3, outcome: { status: "skipped", stoppedAt: 2 } },
    ]);
    expect(submitted).toHaveLength(fault === "scope" ? 1 : 2);
  }
});

it("keeps an unanswered command's identity so asking again never applies it twice", async () => {
  const { submitted, call } = sharedWorld([503, 503, 503, 200], []);
  // The say applies at once, but every answer to it times out.
  const said = await call("shared_say", { token: "guest-token", text: "Hello." });
  // Three attempts of the very same bytes (one command id, one envelope), then pending, not refused.
  expect(submitted).toHaveLength(3);
  expect(new Set(submitted).size).toBe(1);
  expect(said.outcome).toMatchObject({ status: "pending", code: "owner_mailbox_timeout" });
  // A pending outcome leaves the feed checkpoint: its act is not read, so not lost, here.
  expect(said).not.toHaveProperty("perceived");
  expect(said.outcome).not.toHaveProperty("text");
  expect((await call("shared_wait", { token: "guest-token" })).outcome).toEqual({
    status: "waited",
  });
  const again = await call("shared_retry", { token: "guest-token", retry: said.outcome.retry });
  expect(submitted).toHaveLength(4);
  expect(submitted[3]).toBe(submitted[0]);
  // The say appears once, in the retry's text.
  expect(again.outcome).toEqual({
    status: "committed",
    placeId: "beacon.hall",
    text: "You said: Hello.",
  });
  expect((await call("shared_wait", { token: "guest-token" })).outcome).toEqual({
    status: "waited",
  });
});

it("names where a retried move arrived as the reply's exits name it, and never by id", async () => {
  // The move commits unanswered; by the retry the guest stands in the hall again (#1869).
  for (const [arrival, text] of [
    ["beacon.gallery", "You arrive in Chart gallery."],
    ["beacon.tower", "You arrive."],
  ] as const) {
    const { call } = sharedWorld([503, 503, 503, 200], [], [], arrival);
    const gone = await call("shared_go", { token: "guest-token", exit: "south" });
    expect(gone.outcome).toMatchObject({ status: "pending" });
    const again = await call("shared_retry", { token: "guest-token", retry: gone.outcome.retry });
    expect(again.outcome).toEqual({ status: "committed", placeId: arrival, text });
  }
});

it("gives a guest who goes to another place of the world a token that plays there", async () => {
  const minted: unknown[] = [];
  const crossing = { spaceId: "beacon.tower" };
  const { call, reads } = sharedWorld([200], [], [], undefined, { crossing }, async (request) => {
    if (request.method === "GET") return Response.json({ scope: SCOPE });
    minted.push([request.headers.get("authorization"), await request.json()]);
    return Response.json({ token: "tower-token" }, { status: 201 });
  });
  const token = "guest-token";
  const on = { token: "tower-token", unobserved: { error: "on-the-way" } };
  const text = expect.stringMatching(/^You are on your way/u);
  const outcome = { status: "committed", crossing, text };
  const { worldId, timelineId } = SCOPE;
  // Nothing is looked at with the token of the place they left; `may` is read where they are going.
  for (const [name, args, read] of [
    ["shared_go", { exit: "up" }, []],
    ["play_act", { action: { kind: "go", exit: "up" } }, ["world", "look"]],
  ] as const) {
    expect(await call(name, { token, ...args }), name).toMatchObject({ ...on, outcome });
    expect(reads.splice(0)).toEqual(read.map((path) => `/v1/runtime/visitors/${path}`));
    expect(minted.splice(0)).toEqual([
      ["Bearer guest-token", { world: { worldId, timelineId, ...crossing } }],
    ]);
  }
  const acts = [{ tool: "shared_go", exit: "up" }];
  const { results } = await call("shared_sequence", { token, acts });
  expect(results).toMatchObject([{ ...on, outcome }]);
  expect(reads).toEqual([]);

  const undone = { acts: 1, players: ["player"], kept: [], spaceId: crossing.spaceId };
  const restored = sharedWorld([200], [], [], undefined, { undone }, async (request) => {
    if (request.method === "GET") return Response.json({ scope: SCOPE });
    expect(await request.json()).toEqual({ world: { worldId, timelineId, ...crossing } });
    return Response.json({ token: "restored-token" }, { status: 201 });
  });
  const back = await restored.call("play_undo", { token });
  expect(back).toMatchObject({
    token: "restored-token",
    outcome: { status: "committed", undone, text: "Taken back." },
  });
  expect(back).not.toHaveProperty("unobserved");
  expect(restored.reads).toEqual(["/v1/runtime/visitors/world", "/v1/runtime/visitors/look"]);
});

it("tells a guest how many a use took: named, asked of a character or in their own words", async () => {
  const lost = { kind: "sheep", quantity: 2 };
  const use = { targetId: "flock", use: "strike" };
  const answer = { characterId: "keeper", outcome: "done" };
  const ruling = { changed: true, act: { kind: "ask" }, reason: "ask the keeper to strike" };
  for (const [name, args, told] of [
    ["shared_use", { toolId: "stick", ...use }, {}],
    ["shared_ask", { characterId: "keeper", act: "use", thingId: "stick", ...use }, { answer }],
    ["shared_attempt", { text: "Have the keeper drive them off." }, { answer, ruling }],
  ] as const) {
    const { call } = sharedWorld([200], [], [], undefined, { lost, ...told });
    const { outcome } = await call(name, { token: "guest-token", ...args });
    expect(outcome, name).toMatchObject({ status: "committed", lost, ...told });
  }
});

it("resubmits only the guest's own visitor command in its own space, within the argument limit", async () => {
  const { submitted, call } = sharedWorld([503, 503, 503], []);
  const said = await call("shared_say", { token: "guest-token", text: "Hello." });
  const bytes = submitted[0]!;
  const envelope = JSON.parse(bytes);
  const command = decodeCanonicalNode(envelope.command) as {
    readonly attribution: Record<string, unknown>;
  };
  const retry = (value: unknown) =>
    call("shared_retry", {
      token: "guest-token",
      retry: btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value)))),
    });
  const signed = said.outcome.retry as string;
  const [header, , mac] = signed.split(".");
  const edited = { ...decodeJwt(signed), bytes: bytes.replace("Hello.", "Edited.") };
  expect(edited.bytes).not.toBe(bytes);
  const invalid = { refused: { ok: false, status: 422, error: "invalid-retry" } };
  expect(
    await call("shared_retry", {
      token: "guest-token",
      retry: [header, base64url.encode(JSON.stringify(edited)), mac].join("."),
    }),
  ).toEqual(invalid);
  expect(await call("shared_retry", { token: "other-guest", retry: signed })).toEqual(invalid);
  installRuntimeClock(offsetClock(() => 5 * 60_000));
  try {
    expect(await call("shared_retry", { token: "guest-token", retry: signed })).toEqual(invalid);
  } finally {
    installRuntimeClock(undefined);
  }
  const forged = [
    envelope,
    // An unsigned change from speech to a referee command could spend the world’s budget.
    { ...envelope, command: encodeCanonicalNode({ ...command, type: "visitor.referee" }) },
    // Another visitor's command.
    {
      ...envelope,
      command: encodeCanonicalNode({
        ...command,
        attribution: { ...command.attribution, personaId: "persona-guest-ffffff" },
      }),
    },
    // Another space's.
    { ...envelope, spaceId: "elsewhere" },
  ];
  for (const value of forged)
    expect(await retry(value)).toEqual({
      refused: { ok: false, status: 422, error: "invalid-retry" },
    });
  expect(submitted).toHaveLength(3);
  expect(said.outcome.status).toBe("pending");
  // The argument limit a signed-in visitor's command tools hold their input to (64 KiB).
  const big = await call("shared_retry", { token: "guest-token", retry: "A".repeat(65 * 1024) });
  expect(big).toEqual({ refused: { ok: false, status: 400, error: "invalid_tool_input" } });
  expect(submitted).toHaveLength(3);
});

it("returns a command's outcome even when the observation after it fails", async () => {
  // A pending outcome reads only the look, which fails here.
  const pending = sharedWorld([503, 503, 503], [503]);
  const said = await pending.call("shared_say", { token: "guest-token", text: "Hello." });
  expect(said.outcome).toMatchObject({ status: "pending", retry: expect.any(String) });
  expect(said.unobserved).toMatchObject({ status: 503, error: "database_unavailable" });

  const committed = sharedWorld([200], [200, 503]);
  const done = await committed.call("shared_say", { token: "guest-token", text: "Hello." });
  expect(done.outcome).toEqual({ status: "committed", placeId: "beacon.hall" });
  expect(done.unobserved).toMatchObject({ status: 503 });

  const whisper = await sharedWorld([200], [200, 503]).call("shared_whisper", {
    token: "guest-token",
    personId: "persona-guest-abcdef",
    text: "Psst.",
  });
  expect(whisper.outcome).toEqual({
    status: "committed",
    placeId: "beacon.hall",
    text: "You whispered to Guest Robin: Psst.",
  });
  expect(whisper.unobserved).toMatchObject({ status: 503 });
});

it("preserves unread speech when a resumed guest's look fails", async () => {
  const { call, reads } = sharedWorld([200], [503], ["visitor said: Still here."]);
  const guest = { token: "guest-token" };
  expect((await call("shared_join", guest)).refused).toMatchObject({ status: 503, ...guest });
  expect(reads).toEqual(["/v1/runtime/visitors/look"]);
  const next = await call("shared_wait", guest);
  expect(next.perceived).toEqual(["visitor said: Still here."]);
  expect(next.look.exits).toEqual([{ id: "south" }]);
  expect(next.look.actions).toContainEqual({ kind: "go", exit: "south" });
  expect((await call("shared_wait", guest)).perceived).toEqual([]);
});
