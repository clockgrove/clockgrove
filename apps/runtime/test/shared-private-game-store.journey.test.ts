// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: In a shared private game each visitor's action IDs, stored answers and calls stay
//   their own, invitations fill open seats without withdrawing one early, a member's repeat join
//   keeps the game alive, the game's turns are everyone's together, and a referee ruling another
//   visitor made impossible is refused naming the change, while a game nobody joined refuses it
//   after any turn as before. Guests show, pass and play hidden pieces over the act route and MCP,
//   each new game is dealt past the last, and a copy keeps its source's hands.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RefereeRuling } from "@clockgrove/simulator";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import {
  decodePrivateGameAnswer,
  decodePrivateGameJournal,
} from "../../../packages/client/src/index.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { createTestIssuer, type TestIssuer } from "../local/test-issuer.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";
import { durableObjectGameSql, openGameStore } from "../src/private-game-store.js";
import { openPrivateGames, type RefereePort, type TalkPort } from "../src/private-games.js";

const origin = "https://shared.example";
const HOUR = 60 * 60 * 1000;
const scratch = "Pry at the desk drawer with the hammer claw, scratching the wood.";
const strike = {
  kind: "referee",
  action: scratch,
  toolId: "beacon.hammer",
  targetId: "beacon.desk",
};
const completion = { answerBytes: 1, elapsedMs: 1, modelCalls: [] };

/** node:sqlite as a Durable Object's SQL storage, the hosted store's own port. */
function storage() {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const many = query.split(";").filter((part) => part.trim()).length > 1;
        if (many) db.exec(query);
        const rows = many ? [] : db.prepare(query).all(...(bindings as never[]));
        return { toArray: () => rows as Record<string, unknown>[] };
      },
    },
    transactionSync<T>(run: () => T): T {
      db.exec("BEGIN");
      try {
        const result = run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

/** A world serving the lighthouse game in-process, its referee answering only when released. */
async function world(
  maximum: number,
  onTestFinished: (cleanup: () => Promise<void>) => void,
  rules: object = {},
  sqlite = storage(),
  owner?: TestIssuer,
  ports: { referee?: RefereePort; talk?: TalkPort } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "shared-private-game-store-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const game = { points: [], win: { kind: "moved", spaceId: "beacon.tower" }, ...rules };
  await writeLighthouseGame(directory, { ...game, visitors: { maximum } }, "cyclic");
  const { definition } = (await privateGameDefinition(await localWorldSource(directory)))!;
  let shift = 0;
  const store = openGameStore(durableObjectGameSql(sqlite), () => Date.now() + shift);
  const { tenantId, worldId, timelineId } = definition.state;
  const games = openPrivateGames({
    scope: { tenantId, worldId, timelineId },
    spaces: [...new Set(definition.policy.spaceDefinitions.map((space) => space.id))],
    definition,
    worldId,
    telemetry: {} as never,
    store,
    guest: { issuer: `${origin}/private-games`, audience: origin },
    issuers: owner ? [owner.setting] : [],
    keys: {},
    environment: "local",
  });
  let asked: (() => void) | undefined;
  let rule: ((ruling: RefereeRuling) => void) | undefined;
  const referee = () => {
    asked?.();
    return new Promise<RefereeRuling>((resolve) => {
      rule = resolve;
    });
  };
  const { fetch } = games.bind(
    async () => (owner ? ("owner" as never) : undefined),
    owner && (async () => ({ principalId: "owner", conversation: true, privateCognition: true })),
    undefined,
    ports.referee ?? referee,
    undefined,
    ports.talk,
  );
  const call = async (route: string, token?: string, body?: object) => {
    const response = await fetch(
      new Request(`${origin}/v1/private-games${route}`, {
        method: body ? "POST" : "GET",
        ...(token && { headers: { authorization: `Bearer ${token}` } }),
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, body: JSON.parse(await response.text()) };
  };
  /** Sends `body` as a referee act and answers once the referee has been asked. */
  const pending = async (route: string, token: string) => {
    const reached = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const answer = call(route, token, strike);
    await reached;
    return { answer, rule: (ruling: RefereeRuling) => rule!(ruling) };
  };
  const later = (ms: number) => {
    shift += ms;
  };
  /** The MCP adapter's internal event read for the caller, with its query. */
  const observe = async (gameId: string, token: string, query: string) => {
    const response = await fetch(
      new Request(`${origin}/internal/private-game-events/${gameId}?${query}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    return JSON.parse(await response.text());
  };
  /** The game's state as its row holds it. */
  const row = (gameId: string) =>
    String(sqlite.db.prepare("SELECT state FROM games WHERE id = ?").get(gameId)?.state);
  return { call, fetch, pending, store, later, observe, row, sqlite };
}

it("keeps each visitor's action IDs, answers and calls their own, and asks the referee's question again once another visitor changed it", async ({
  onTestFinished,
}) => {
  const { call, pending, store, later } = await world(5, onTestFinished);
  const ada = (await call("", undefined, { name: "Ada" })).body;
  const id = `/${ada.answer.gameId}`;

  // Five seats: three outstanding invitations withdraw none, and the first still works.
  const invitations = [];
  for (let index = 0; index < 3; index++)
    invitations.push((await call(`${id}/invitations`, ada.token, {})).body.invitation);
  const bo = (await call("/join", undefined, { invitation: invitations[0], name: "Bo" })).body;
  expect(bo.answer.look.name).toBe("Lighthouse hall");

  // A member presenting an unused invitation keeps the game alive; the invitation stays usable.
  const active = async () => (await store.list(ada.answer.guestId, 10)).games[0]!.lastActiveAtMs;
  const before = await active();
  later(HOUR);
  expect(await call("/join", bo.token, { invitation: invitations[1] })).toMatchObject({
    status: 409,
    body: { error: "already-member" },
  });
  expect((await active()) - before).toBeGreaterThanOrEqual(HOUR);

  // One action ID sent by both: each is applied and answered as its own sender's.
  const actionId = crypto.randomUUID();
  const listened = await call(`${id}/act?actionId=${actionId}`, ada.token, { kind: "listen" });
  const moved = await call(`${id}/act?actionId=${actionId}`, bo.token, {
    kind: "move",
    exit: "north",
  });
  expect([listened.status, moved.status]).toEqual([200, 200]);
  expect(moved.body.look.name).toBe("Chart gallery");
  expect(await call(`${id}/act?actionId=${actionId}`, ada.token, { kind: "listen" })).toEqual({
    status: 409,
    body: { error: "duplicate-action" },
  });
  const gameId = ada.answer.gameId as string;
  expect(JSON.parse(store.actionAnswer(gameId, bo.answer.guestId, actionId)!.body).look.name).toBe(
    "Chart gallery",
  );

  // Only the visitor who made a call completes it, by sequence or by action ID.
  expect(await call(`${id}/calls/1/complete`, bo.token, completion)).toEqual({
    status: 404,
    body: { error: "unknown-call" },
  });
  expect(await call(`${id}/calls/1/complete`, ada.token, completion)).toEqual({
    status: 200,
    body: { sequence: 1 },
  });
  const adaCall = await call(`${id}/calls/${actionId}/complete`, ada.token, completion);
  const boCall = await call(`${id}/calls/${actionId}/complete`, bo.token, completion);
  expect([adaCall.status, boCall.status]).toEqual([200, 200]);
  expect(adaCall.body.sequence).not.toBe(boCall.body.sequence);

  // Bo comes back and takes the hammer while the referee rules on Ada's strike with it.
  expect((await call(`${id}/act`, bo.token, { kind: "move", exit: "south" })).status).toBe(200);
  const strikes = await pending(`${id}/act`, ada.token);
  expect(
    (await call(`${id}/act`, bo.token, { kind: "pickup", objectId: "beacon.hammer" })).status,
  ).toBe(200);
  strikes.rule({ kind: "none" });
  const struck = await strikes.answer;
  const told = "Since you last looked, Bo took the Hammer.";
  expect(struck.status).toBe(200);
  expect(struck.body.refusal.reason).toContain(told);
  expect(JSON.stringify((await call(`${id}/why`, ada.token)).body)).toContain(told);
});

it("counts only the game's active turns, as the simulator does, and ends the game at its limit", async ({
  onTestFinished,
}) => {
  const { call, store } = await world(5, onTestFinished);
  const ada = (await call("", undefined, { name: "Ada" })).body;
  const id = `/${ada.answer.gameId}`;
  const gameId = ada.answer.gameId as string;
  const listen = async (token: string) =>
    expect((await call(`${id}/act`, token, { kind: "listen" })).status).toBe(200);
  // Three turns, one undone, then a fresh start: the journal keeps all three actions.
  for (let index = 0; index < 3; index++) await listen(ada.token);
  expect((await call(`${id}/undo`, ada.token, {})).body.turn).toBe(2);
  expect((await call(`${id}/start-over`, ada.token, {})).body.turn).toBe(0);
  const invitations = [];
  for (let index = 0; index < 2; index++)
    invitations.push((await call(`${id}/invitations`, ada.token, {})).body.invitation);
  const bo = (await call("/join", undefined, { invitation: invitations[0], name: "Bo" })).body;
  const listed = async () => (await store.list(ada.answer.guestId, 10)).games[0];
  const recorded = () =>
    store.inspectJournal(gameId)!.filter((entry) => entry.kind === "action").length;

  // Both visitors' turns count together; the discarded ones do not.
  for (let turn = 0; recorded() < 256; turn++) await listen(turn % 2 ? bo.token : ada.token);
  expect(await listed()).toMatchObject({ turn: 253, status: "playing" });
  for (let turn = 0; turn < 3; turn++) await listen(bo.token);
  expect(await listed()).toMatchObject({ turn: 256, status: "ended" });
  expect(store.peekRecord(gameId, ada.answer.guestId)!.endings).toHaveLength(1);
  expect((await call(`${id}/act`, ada.token, { kind: "listen" })).body.refusal.code).toBe(
    "turn-limit",
  );

  // A finished game takes nobody more, with a plain reason, as it does after a win: an invitation
  // issued before the end says so too.
  const finished = { status: 409, body: { error: "game-finished", reason: "This game is over." } };
  expect(await call("/join", undefined, { invitation: invitations[1] })).toEqual(finished);
  expect(await call(`${id}/invitations`, ada.token, {})).toEqual(finished);
  // Someone outside the game is refused as about an unknown game, with a reason.
  const stranger = (await call("", undefined, { name: "Cal" })).body;
  const notYours = {
    status: 404,
    body: { error: "unknown-game", reason: "You are not playing a game with that id." },
  };
  expect(await call(`${id}/invitations`, stranger.token, {})).toEqual(notYours);
  expect(await call(`/${crypto.randomUUID()}/invitations`, stranger.token, {})).toEqual(notYours);
  expect(
    await call(`${id}/invitations/withdraw`, stranger.token, { invitation: invitations[1] }),
  ).toEqual(notYours);
});

it("refuses a pending ruling after any turn in a game nobody joined, as before", async ({
  onTestFinished,
}) => {
  const { call, pending } = await world(5, onTestFinished);
  const ada = (await call("", undefined, { name: "Ada" })).body;
  const id = `/${ada.answer.gameId}`;
  const strikes = await pending(`${id}/act`, ada.token);
  expect((await call(`${id}/act`, ada.token, { kind: "listen" })).status).toBe(200);
  strikes.rule({ kind: "none" });
  expect(await strikes.answer).toEqual({ status: 409, body: { error: "game-changed" } });
  expect((await call(id, ada.token)).body.turn).toBe(1);
});

it("tells a visitor who another visitor took a thing from, through a contested act, and keeps event cursors their own", async ({
  onTestFinished,
}) => {
  const { call, store, observe } = await world(2, onTestFinished);
  const ada = (await call("", undefined, { name: "Ada" })).body;
  const id = `/${ada.answer.gameId}`;
  const gameId = ada.answer.gameId as string;
  const { invitation } = (await call(`${id}/invitations`, ada.token, {})).body;
  const bo = (await call("/join", undefined, { invitation, name: "Bo" })).body;
  expect((await call(`${id}/act`, ada.token, { kind: "listen" })).status).toBe(200);
  const place = await observe(gameId, ada.token, "place=1");
  const outcome = await observe(gameId, ada.token, "");
  const recorded = store.inspectJournal(gameId)!.length;

  // Bo takes the hammer Ada saw: her strike, sent as contested, is refused naming Bo's turn.
  const pickup = { kind: "pickup", objectId: "beacon.hammer" };
  expect((await call(`${id}/act`, bo.token, pickup)).body.refusal).toBeUndefined();
  const strike = { kind: "use", toolId: "beacon.hammer", targetId: "beacon.desk", use: "strike" };
  const contested = await call(`${id}/act?contested=1`, ada.token, strike);
  expect(contested.body.refusal.reason).toMatch(/^Since you last looked, Bo took the Hammer\./u);
  // A thing nobody took from her is unknown, and asking records nothing.
  const after = store.inspectJournal(gameId)!.length;
  for (const objectId of ["beacon.desk", "beacon.nothing"])
    expect(await call(`${id}/act?contested=1`, ada.token, { kind: "pickup", objectId })).toEqual({
      status: 422,
      body: { error: "unknown-id" },
    });
  expect(store.inspectJournal(gameId)!.length).toBe(after);
  expect(after).toBeGreaterThan(recorded);

  // Ada's event cursors count only her own journal, where Bo's turn is one entry: what she saw
  // of his pickup.
  const seen = { position: 4 };
  expect(await observe(gameId, ada.token, "place=1")).toEqual({ ...place, ...seen });
  expect(await observe(gameId, ada.token, "")).toEqual({ ...outcome, ...seen });
  expect(await observe(gameId, ada.token, `after=${outcome.position}`)).toEqual({
    ...outcome,
    ...seen,
  });
  expect((await observe(gameId, bo.token, "")).position).toBeLessThan(after);
});

it("lets a contested act name only an id that was in the visitor's own view", async ({
  onTestFinished,
}) => {
  const { call, store } = await world(2, onTestFinished);
  // Bo takes the hammer before Ada joins and keeps it, so her view never shows it.
  const bo = (await call("", undefined, { name: "Bo" })).body;
  const id = `/${bo.answer.gameId}`;
  const hammer = { objectId: "beacon.hammer" };
  expect((await call(`${id}/act`, bo.token, { kind: "pickup", ...hammer })).status).toBe(200);
  const { invitation } = (await call(`${id}/invitations`, bo.token, {})).body;
  const ada = (await call("/join", undefined, { invitation, name: "Ada" })).body;
  expect(JSON.stringify(ada)).not.toContain("beacon.hammer");
  const recorded = store.inspectJournal(bo.answer.gameId)!.length;
  // Neither that id nor the name "Hammer" reaches the world, and neither answer names Bo.
  for (const objectId of ["beacon.hammer", "Hammer"]) {
    const answer = await call(`${id}/act?contested=1`, ada.token, { kind: "pickup", objectId });
    expect(answer).toEqual({ status: 422, body: { error: "unknown-id" } });
  }
  expect(store.inspectJournal(bo.answer.gameId)!.length).toBe(recorded);
});

it("lets a contested act name an id that was in the visitor's view after another's turn", async ({
  onTestFinished,
}) => {
  const { call } = await world(2, onTestFinished);
  // Ada joins while Bo holds the hammer; he sets it down in her sight, then takes it again.
  const bo = (await call("", undefined, { name: "Bo" })).body;
  const id = `/${bo.answer.gameId}`;
  const hammer = { objectId: "beacon.hammer" };
  expect((await call(`${id}/act`, bo.token, { kind: "pickup", ...hammer })).status).toBe(200);
  const { invitation } = (await call(`${id}/invitations`, bo.token, {})).body;
  const ada = (await call("/join", undefined, { invitation, name: "Ada" })).body;
  expect(JSON.stringify(ada)).not.toContain("beacon.hammer");
  expect((await call(`${id}/act`, bo.token, { kind: "drop", ...hammer })).status).toBe(200);
  expect(JSON.stringify((await call(`${id}/look`, ada.token)).body)).toContain("beacon.hammer");
  expect((await call(`${id}/act`, bo.token, { kind: "pickup", ...hammer })).status).toBe(200);
  // Her look is a read and records nothing, yet her strike is told of Bo's latest take.
  const use = { kind: "use", toolId: "beacon.hammer", targetId: "beacon.desk", use: "strike" };
  const struck = await call(`${id}/act?contested=1`, ada.token, use);
  expect(struck.status).toBe(200);
  expect(struck.body.refusal.reason).toMatch(/^Since you last looked, Bo took the Hammer\./u);
});

it("keeps a visitor's words once in the game's row, however many hear them", async ({
  onTestFinished,
}) => {
  const { call, row } = await world(3, onTestFinished);
  const ada = (await call("", undefined, { name: "Ada" })).body;
  const id = `/${ada.answer.gameId}`;
  const listeners = [];
  for (const name of ["Bo", "Cy"]) {
    const { invitation } = (await call(`${id}/invitations`, ada.token, {})).body;
    listeners.push((await call("/join", undefined, { invitation, name })).body);
  }
  const words = 'The tide turns at the third bell, "quoted" and plain.';
  expect((await call(`${id}/act`, ada.token, { kind: "say", text: words })).status).toBe(200);
  // Each listener's speech entry takes the words from Ada's act, so the row holds them once.
  expect(row(ada.answer.gameId).split(JSON.stringify(words).slice(1, -1))).toHaveLength(2);
  for (const listener of listeners) {
    const { perceptions } = (await call(`${id}/perceptions?after=0`, listener.token)).body;
    expect(perceptions).toContainEqual(
      expect.objectContaining({
        perception: expect.objectContaining({ kind: "speech", text: words }),
      }),
    );
  }
});

it("keeps a talk's question and answer once in the game's row, however many hear them", async ({
  onTestFinished,
}) => {
  const unavailable = 'The Pilot only grunts, "aye".';
  const pilot = {
    id: "beacon.pilot",
    placeId: "beacon.gallery",
    persona: "The harbour pilot, who watches the gallery.",
    speech: "Short and gruff.",
    unavailable,
  };
  const { call, row } = await world(3, onTestFinished, { characters: [pilot] });
  const ada = (await call("", undefined, { name: "Ada" })).body;
  const id = `/${ada.answer.gameId}`;
  const listeners = [];
  for (const name of ["Bo", "Cy"]) {
    const { invitation } = (await call(`${id}/invitations`, ada.token, {})).body;
    listeners.push((await call("/join", undefined, { invitation, name })).body);
  }
  for (const visitor of [ada, ...listeners])
    expect((await call(`${id}/act`, visitor.token, { kind: "move", exit: "north" })).status).toBe(
      200,
    );
  const topic = 'Where did the lens go, "pilot"?';
  const talk = { kind: "talk", characterId: "beacon.pilot", topic };
  expect((await call(`${id}/act`, ada.token, talk)).status).toBe(200);
  // Each listener's speech entries take the words from Ada's act: the question and the answer.
  const state = row(ada.answer.gameId);
  expect(state.split(JSON.stringify(topic).slice(1, -1))).toHaveLength(2);
  expect(state.split(JSON.stringify(unavailable).slice(1, -1))).toHaveLength(2);
  for (const listener of listeners) {
    const { perceptions } = (await call(`${id}/perceptions?after=0`, listener.token)).body;
    expect(perceptions.map(({ perception }: { perception: object }) => perception)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "speech", text: topic }),
        expect.objectContaining({
          kind: "speech",
          speaker: expect.objectContaining({ kind: "inhabitant" }),
          text: unavailable,
        }),
      ]),
    );
  }
});

it("asks the character for a talk the referee chose from free words, as for the named talk", async ({
  onTestFinished,
}) => {
  const pilot = {
    id: "beacon.pilot",
    placeId: "beacon.gallery",
    persona: "The harbour pilot, who watches the gallery.",
    speech: "Short and gruff.",
    unavailable: "The Pilot only grunts.",
  };
  const chosen = { kind: "talk", characterId: "beacon.pilot" } as const;
  const asked: unknown[] = [];
  const { call, row } = await world(
    1,
    onTestFinished,
    { characters: [pilot] },
    undefined,
    undefined,
    {
      referee: async () => ({ kind: "act", act: chosen }),
      talk: async (request) => {
        asked.push(request);
        return { text: "Fog by dawn." };
      },
    },
  );
  const ada = (await call("", undefined, {})).body;
  const id = `/${ada.answer.gameId}`;
  expect((await call(`${id}/act`, ada.token, { kind: "move", exit: "north" })).status).toBe(200);
  const action = "ask the pilot what the weather will do";
  const talked = await call(`${id}/act`, ada.token, { kind: "referee", action });
  expect(talked.status).toBe(200);
  expect(asked).toHaveLength(1);
  expect(talked.body.speech.map(({ text }: { text: string }) => text)).toEqual(["Fog by dawn."]);
  expect(talked.body.ruling).toMatchObject({ changed: true, act: chosen });
  // The journal keeps the talk and its reply, so replay never asks the character again.
  const state = row(ada.answer.gameId);
  expect(state).toContain("Fog by dawn.");
  expect(state).not.toContain(action);
});

async function holdingRules() {
  const stream = (await buildVisitorWorldSource()).manifest.randomStreams[0].name;
  const pieces = ["Moth", "Lamp", "Tide", "Gull", "Rope"].map((name) => ({
    id: `piece-${name.toLowerCase()}`,
    name: `${name} card`,
  }));
  return { holdings: { stream, pieces, deal: 2, outside: "count" } };
}

it("lets a guest show, pass and play a piece over the act route and MCP, telling the other only that", async ({
  onTestFinished,
}) => {
  const { call, fetch } = await world(2, onTestFinished, await holdingRules());
  const ada = (await call("", undefined, { name: "Ada" })).body;
  const id = `/${ada.answer.gameId}`;
  const { invitation } = (await call(`${id}/invitations`, ada.token, {})).body;
  const bo = (await call("/join", undefined, { invitation, name: "Bo" })).body;
  const answerOf = (body: { answer: unknown }) => decodePrivateGameAnswer(body.answer);
  const [first, second] = answerOf(ada).holding!.pieces;
  const own = answerOf(bo).holding!;
  expect([first, second, ...own.pieces].map((piece) => piece!.private)).toEqual(
    Array(4).fill(true),
  );
  expect(own).toMatchObject({ others: [{ id: "visitor-person-1", name: "Ada", count: 2 }] });

  // A guest's app plays through the MCP act tool, which reaches the same route.
  const client = new Client({ name: "guest", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      fetch: async (url, init) =>
        (await handleGuestMcpRequest(new Request(url, init), {
          ownOrigin: origin,
          games: fetch,
          runtime: async () => Response.json({ error: "not_found" }, { status: 404 }),
        })) as Response,
    }),
  );
  onTestFinished(() => client.close());
  const act = async (action: object) => {
    const args = { gameId: ada.answer.gameId, token: ada.token, action };
    const { content } = await client.callTool({ name: "act", arguments: args });
    return JSON.parse((content as { text: string }[])[0]!.text);
  };
  const others = async () =>
    JSON.stringify(
      await Promise.all(
        ["look", "journal", "perceptions?after=0", "score", "why", "recap"].map((route) =>
          call(`${id}/${route}`, bo.token),
        ),
      ),
    );
  const personId = "visitor-person-2";
  expect((await act({ kind: "play", pieceId: own.pieces[0]!.id })).refusal).toEqual({
    code: "not-held",
    reason: "You hold no such piece.",
  });
  expect((await act({ kind: "show", pieceId: first!.id, personId })).refusal).toBeUndefined();
  const shown = await others();
  expect(shown).toContain(`Ada showed you the ${first!.name}.`);
  expect(shown).not.toContain(second!.name);
  expect(shown).not.toContain(second!.id);

  const passed = await call(`${id}/act`, ada.token, { kind: "pass", pieceId: first!.id, personId });
  expect(answerOf({ answer: passed.body }).holding!.pieces).toEqual([second]);
  expect((await act({ kind: "play", pieceId: second!.id })).holding.pieces).toEqual([]);
  expect(await others()).toContain(`Ada played the ${second!.name}.`);
  const looked = answerOf((await call(`${id}/look`, bo.token)).body);
  expect(looked.holding!.pieces).toEqual([...own.pieces, first]);
  const { journal } = decodePrivateGameJournal((await call(`${id}/journal`, ada.token)).body);
  expect(journal.flatMap((entry) => (entry.kind === "action" ? [entry.action.kind] : []))).toEqual([
    "show",
    "pass",
    "play",
  ]);
});

it("deals each new game with holdings past the last, even from a store opened again", async ({
  onTestFinished,
}) => {
  const rules = await holdingRules();
  const first = await world(1, onTestFinished, rules);
  const dealOf = (store: typeof first.store, answer: { gameId: string }) =>
    store.inspectJournal(answer.gameId)?.[0];
  const ada = (await first.call("", undefined, {})).body;
  expect(ada.answer.holding.pieces).toHaveLength(2);
  expect(dealOf(first.store, ada.answer)).toMatchObject({ deal: { draw: 0 } });
  const kept = first.store.dealt() as { draw: number };
  expect(kept.draw).toBeGreaterThan(0);

  // The host opens its store again: the next game starts where the dealing stood, not at the first.
  const again = await world(1, onTestFinished, rules, first.sqlite);
  const bo = (await again.call("", undefined, {})).body;
  expect(dealOf(again.store, bo.answer)).toMatchObject({ deal: kept });
  expect((again.store.dealt() as { draw: number }).draw).toBeGreaterThan(kept.draw);
});

it("copies a game with holdings on the hands its source was dealt", async ({ onTestFinished }) => {
  const owner = await createTestIssuer();
  const { call, store } = await world(1, onTestFinished, await holdingRules(), undefined, owner);
  await call("", undefined, {});
  const ada = (await call("", undefined, {})).body;
  const [first, second] = ada.answer.holding.pieces;
  const id = `/${ada.answer.gameId}`;
  expect((await call(`${id}/act`, ada.token, { kind: "play", pieceId: first.id })).status).toBe(
    200,
  );
  const dealt = store.dealt();
  const copy = await call(`${id}/copy`, await owner.mint("owner"), { position: 2 });
  expect(copy).toMatchObject({ status: 200, body: { answer: { turn: 1 } } });
  expect(copy.body.answer.holding.pieces).toEqual([second]);
  // The copy spent no new deal, so the next game is dealt where it would have been.
  expect(store.dealt()).toEqual(dealt);
});
