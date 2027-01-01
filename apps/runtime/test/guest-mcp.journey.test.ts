// test-tier: 0
// test-seconds: 1
// test-claim: Guests recover unanswered commands and observations without repeating an act.
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { base64url, decodeJwt } from "jose";
import { expect, it } from "vitest";
import { installRuntimeClock, offsetClock } from "../src/clock.js";
import { type GuestMcp, handleGuestMcpRequest } from "../src/guest-mcp.js";
import { playerRequest } from "./player-request.js";

// Shared play's command recovery, against a runtime that leaves commands unanswered.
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
  const acts: object[] = [];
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
      const state =
        path === "/v1/runtime/visitors/state"
          ? ((await request.json()) as { command?: true; news?: true })
          : undefined;
      if (state?.command)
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
            commandId: (decodeCanonicalNode(JSON.parse(bytes).command) as { commandId: string })
              .commandId,
            value: { status: "committed", visitorSpaceId: arrival ?? "beacon.hall", ...told },
          }),
        );
      }
      reads.push(path);
      if (path === "/v1/runtime/visitors/world")
        return Response.json({ time: { moves: "own", running: true }, refused: [] });
      const status = observations.shift() ?? 200;
      if (status >= 500) return Response.json({ error: "database_unavailable" }, { status });
      if (state && !state.news)
        return Response.json({
          spaceId: "beacon.hall",
          name: "Lighthouse hall",
          ...(acts.length && { acts }),
          exits: arrival
            ? [{ name: "south", destination: "Chart gallery", to: "beacon.gallery" }]
            : [],
          enterable: ["south"],
          people: [{ id: "persona-guest-abcdef", name: "Guest Robin", kind: "visitor" }],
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
          params: playerRequest(name, args),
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
  return { submitted, call, reads, acts };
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
    const say = { tool: "say", text: "Hello." };
    const second = fault === "scope" ? say : { ...say, key: "second" };
    const answer = await call("play_sequence", {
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
  const said = await call("say", { token: "guest-token", text: "Hello." });
  // Three attempts of the very same bytes (one command id, one envelope), then pending, not refused.
  expect(submitted).toHaveLength(3);
  expect(new Set(submitted).size).toBe(1);
  expect(said.outcome).toMatchObject({ status: "pending", code: "owner_mailbox_timeout" });
  // A pending outcome leaves the feed checkpoint: its act is not read, so not lost, here.
  expect(said).not.toHaveProperty("perceived");
  expect(said.outcome).not.toHaveProperty("text");
  expect((await call("wait", { token: "guest-token" })).outcome).toEqual({
    status: "waited",
  });
  const again = await call("play_act", { token: "guest-token", retry: said.outcome.retry });
  expect(submitted).toHaveLength(4);
  expect(submitted[3]).toBe(submitted[0]);
  // The say appears once, in the retry's text.
  expect(again.outcome).toEqual({
    status: "committed",
    placeId: "beacon.hall",
    text: "You said: Hello.",
  });
  expect((await call("wait", { token: "guest-token" })).outcome).toEqual({
    status: "waited",
  });
});

it("sounds a retried move once while keeping another completed move", async () => {
  const { call, submitted, acts } = sharedWorld([503, 503, 503, 200], []);
  const token = "guest-token";
  const gone = await call("go", { token, exit: "south" });
  const { commandId } = decodeCanonicalNode(JSON.parse(submitted[0]!).command) as {
    commandId: string;
  };
  const performed = { kind: "move", target: "south" };
  for (const id of ["other", commandId])
    acts.push({
      commandId: id,
      act: "move",
      status: "committed",
      value: { visitorSpaceId: "beacon.hall" },
      performed,
    });
  const again = await call("play_act", { token, retry: gone.outcome.retry });
  expect(again.outcome.performed).toEqual(performed);
  expect(again.look.acts).toHaveLength(2);
  expect(again.look.acts[0].performed).toEqual(performed);
  expect(again.look.acts[1]).not.toHaveProperty("performed");
});

it("names where a retried move arrived as the reply's exits name it, and never by id", async () => {
  // The move commits unanswered; by the retry the guest stands in the hall again (#1869).
  for (const [arrival, text] of [
    ["beacon.gallery", "You arrive in Chart gallery."],
    ["beacon.tower", "You arrive."],
  ] as const) {
    const { call } = sharedWorld([503, 503, 503, 200], [], [], arrival);
    const gone = await call("go", { token: "guest-token", exit: "south" });
    expect(gone.outcome).toMatchObject({ status: "pending" });
    const again = await call("play_act", { token: "guest-token", retry: gone.outcome.retry });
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
  const { tenantId, worldId, timelineId } = SCOPE;
  // Nothing is looked at with the token of the place they left; `may` is read where they are going.
  for (const [name, args, read] of [
    ["play_act", { action: { kind: "go", exit: "up" } }, ["world", "state"]],
  ] as const) {
    expect(await call(name, { token, ...args }), name).toMatchObject({ ...on, outcome });
    expect(reads.splice(0)).toEqual(read.map((path) => `/v1/runtime/visitors/${path}`));
    expect(minted.splice(0)).toEqual([
      ["Bearer guest-token", { world: { tenantId, worldId, timelineId, ...crossing } }],
    ]);
  }
  const acts = [{ tool: "go", exit: "up" }];
  const { results } = await call("play_sequence", { token, acts });
  expect(results).toMatchObject([{ ...on, outcome }]);
  expect(reads).toEqual([]);

  const undone = { acts: 1, players: ["player"], kept: [], spaceId: crossing.spaceId };
  const restored = sharedWorld([200], [], [], undefined, { undone }, async (request) => {
    if (request.method === "GET") return Response.json({ scope: SCOPE });
    expect(await request.json()).toEqual({ world: { tenantId, worldId, timelineId, ...crossing } });
    return Response.json({ token: "restored-token" }, { status: 201 });
  });
  const back = await restored.call("play_undo", { token });
  expect(back).toMatchObject({
    token: "restored-token",
    outcome: { status: "committed", undone, text: "Taken back." },
  });
  expect(back).not.toHaveProperty("unobserved");
  expect(restored.reads).toEqual(["/v1/runtime/visitors/world", "/v1/runtime/visitors/state"]);
});

it("tells a guest how many a use took: named, asked of a character or in their own words", async () => {
  const lost = { kind: "sheep", quantity: 2 };
  const use = { targetId: "flock", use: "strike" };
  const answer = { characterId: "keeper", outcome: "done" };
  const ruling = { changed: true, act: { kind: "ask" }, reason: "ask the keeper to strike" };
  for (const [name, args, told] of [
    ["use", { toolId: "stick", ...use }, {}],
    ["ask", { characterId: "keeper", act: "use", thingId: "stick", ...use }, { answer }],
    ["attempt", { text: "Have the keeper drive them off." }, { answer, ruling }],
  ] as const) {
    const { call } = sharedWorld([200], [], [], undefined, { lost, ...told });
    const { outcome } = await call(name, { token: "guest-token", ...args });
    expect(outcome, name).toMatchObject({ status: "committed", lost, ...told });
  }
});

it("resubmits only the guest's own visitor command in its own space, within the argument limit", async () => {
  const { submitted, call } = sharedWorld([503, 503, 503], []);
  const said = await call("say", { token: "guest-token", text: "Hello." });
  const bytes = submitted[0]!;
  const envelope = JSON.parse(bytes);
  const command = decodeCanonicalNode(envelope.command) as {
    readonly attribution: Record<string, unknown>;
  };
  const retry = (value: unknown) =>
    call("play_act", {
      token: "guest-token",
      retry: btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value)))),
    });
  const signed = said.outcome.retry as string;
  const [header, , mac] = signed.split(".");
  const edited = { ...decodeJwt(signed), bytes: bytes.replace("Hello.", "Edited.") };
  expect(edited.bytes).not.toBe(bytes);
  const invalid = { refused: { ok: false, status: 422, error: "invalid-retry" } };
  expect(
    await call("play_act", {
      token: "guest-token",
      retry: [header, base64url.encode(JSON.stringify(edited)), mac].join("."),
    }),
  ).toEqual(invalid);
  expect(await call("play_act", { token: "other-guest", retry: signed })).toEqual(invalid);
  installRuntimeClock(offsetClock(() => 5 * 60_000));
  try {
    expect(await call("play_act", { token: "guest-token", retry: signed })).toEqual(invalid);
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
  const big = await call("play_act", { token: "guest-token", retry: "A".repeat(65 * 1024) });
  expect(big).toEqual({ refused: { ok: false, status: 400, error: "invalid_tool_input" } });
  expect(submitted).toHaveLength(3);
});

it("returns a command's outcome even when the observation after it fails", async () => {
  // A pending outcome reads only the look, which fails here.
  const pending = sharedWorld([503, 503, 503], [503]);
  const said = await pending.call("say", { token: "guest-token", text: "Hello." });
  expect(said.outcome).toMatchObject({ status: "pending", retry: expect.any(String) });
  expect(said.unobserved).toMatchObject({ status: 503, error: "database_unavailable" });

  const committed = sharedWorld([200], [200, 503]);
  const done = await committed.call("say", { token: "guest-token", text: "Hello." });
  expect(done.outcome).toEqual({ status: "committed", placeId: "beacon.hall" });
  expect(done.unobserved).toMatchObject({ status: 503 });

  const whisper = await sharedWorld([200], [200, 503]).call("whisper", {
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
  expect((await call("play_join", guest)).refused).toMatchObject({ status: 503, ...guest });
  expect(reads).toEqual(["/v1/runtime/visitors/state"]);
  const next = await call("wait", guest);
  expect(next.perceived).toEqual(["visitor said: Still here."]);
  expect(next.look.exits).toEqual([{ id: "south" }]);
  expect(next.may.act).toContainEqual({ kind: "go", exit: "south" });
  expect((await call("wait", guest)).perceived).toEqual([]);
});
