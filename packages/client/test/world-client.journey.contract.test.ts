import { createServer } from "node:http";
import {
  ContractDecodeError,
  decodeBrowserScope,
  decodeWorldStatus,
  type ObjectId,
  type SpaceId,
} from "@clockgrove/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { connectionTicket } from "../src/credentials.js";
import { LivingWorldClient } from "../src/living-world.js";
import { decodeTurnAnswer } from "../src/turn-answer.js";
import { ConversationTurns, memoryTurnStore } from "../src/turns.js";
import { ApiRefusal, type WorldAccess, WorldClient } from "../src/world-client.js";

const scope = decodeBrowserScope({
  tenantId: "tenant-q",
  worldId: "world-q",
  timelineId: "timeline-q",
  spaceId: "space-q",
});
const marks = (target: object) => ({
  ...scope,
  version: 1,
  privacyClass: "public_scene",
  target,
  bounds: { moments: 16, scanEvents: 4000 },
  status: "read",
  scanned: { from: "1", to: "9" },
  reachesStart: true,
  zones: [],
});

/** A world client over a stub fetch that answers in order and records every request. */
function world(...answers: (Response | Error)[]) {
  const sent: { readonly url: string; readonly init: RequestInit; readonly body: unknown }[] = [];
  const points: string[] = [];
  const fetch = vi.fn(async (url: URL | string | Request, init: RequestInit = {}) => {
    sent.push({ url: String(url), init, body: JSON.parse(String(init.body)) });
    const answer = answers.shift();
    if (!answer || answer instanceof Error) throw answer ?? new Error("no answer");
    return answer;
  });
  const client = new WorldClient("http://local.test", {
    fetch: fetch as typeof globalThis.fetch,
    telemetry: { measure: (name, category, value) => points.push(`${name}/${category}/${value}`) },
  });
  return { client, sent, points };
}
const ndjson = (...frames: object[]) =>
  new Response(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""), {
    headers: { "content-type": "application/x-ndjson" },
  });
const signal = new AbortController().signal;
const observer = async () => "observer";

afterEach(() => vi.restoreAllMocks());

it("reads under the scope with exact bodies and refuses an answer about another scope or target", async () => {
  const { client, sent, points } = world(
    new Response(null, { status: 503 }),
    Response.json(marks({ objectId: "a" })),
    Response.json(marks({ zoneId: "bark" })),
    Response.json({ ...marks({ objectId: "a" }), spaceId: "other" }),
    new Error("offline"),
  );
  const cursor = { observedRevision: "10", beforeSequence: "8" };
  await expect(
    client.readEntity(observer, { ...scope, objectId: "a" as ObjectId, cursor }, signal),
  ).rejects.toEqual(new ApiRefusal(503));
  expect(
    await client.readMarks(observer, { version: 1, ...scope, objectId: "a" as ObjectId }, signal),
  ).toMatchObject({ target: { objectId: "a" } });
  await expect(
    client.readMarks(observer, { version: 1, ...scope, zoneId: "porch-boards" }, signal),
  ).rejects.toEqual(new ApiRefusal(403));
  await expect(
    client.readMarks(observer, { version: 1, ...scope, objectId: "a" as ObjectId }, signal),
  ).rejects.toEqual(new ApiRefusal(403));
  await expect(client.readDirectory(observer, signal)).rejects.toEqual(new ApiRefusal(503));
  expect(sent.map(({ url, body }) => [url, body])).toEqual([
    [
      "http://local.test/v1/runtime/entity",
      {
        version: 1,
        ...scope,
        objectId: "a",
        cursor: { observedRevision: "10", beforeSequence: "8" },
      },
    ],
    ["http://local.test/v1/runtime/flashback/marks", { version: 1, ...scope, objectId: "a" }],
    [
      "http://local.test/v1/runtime/flashback/marks",
      { version: 1, ...scope, zoneId: "porch-boards" },
    ],
    ["http://local.test/v1/runtime/flashback/marks", { version: 1, ...scope, objectId: "a" }],
    ["http://local.test/v1/runtime/world-directory", { version: 1 }],
  ]);
  expect(sent[0]?.init).toMatchObject({
    method: "POST",
    cache: "no-store",
    headers: { authorization: "Bearer observer", "content-type": "application/json" },
  });
  // The transport and server failures are measured; a refused answer is not a client error.
  expect(points).toEqual(["client_errors/query/1", "client_errors/query/1"]);
});

it("accepts a region marks answer about the region asked for and refuses another region", async () => {
  const { client } = world(
    Response.json(marks({ regionId: "orchard" })),
    Response.json(marks({ regionId: "meadow" })),
  );
  expect(
    await client.readMarks(observer, { version: 1, ...scope, regionId: "orchard" }, signal),
  ).toMatchObject({ target: { regionId: "orchard" } });
  await expect(
    client.readMarks(observer, { version: 1, ...scope, regionId: "orchard" }, signal),
  ).rejects.toEqual(new ApiRefusal(403));
});

it("a safety rule's refusal carries the rule and the missing claim to the game", async () => {
  const refusal = {
    error: "safety_claim_missing",
    rule: "adults-only-free-text-chat",
    claim: "ageVerified",
  };
  const { client } = world(
    Response.json(refusal, { status: 403 }),
    Response.json(refusal, { status: 403 }),
    Response.json({ error: "authorization_refused" }, { status: 403 }),
  );
  const access: WorldAccess = { credential: observer, scope };
  const safety = { rule: "adults-only-free-text-chat", claim: "ageVerified" };
  expect(await client.say(access, "a" as ObjectId, "Hello")).toEqual({
    refused: "safety_claim_missing",
    safety,
  });
  expect(await client.createConversation(access, "a" as ObjectId)).toEqual({
    refused: "safety_claim_missing",
    safety,
  });
  expect(await client.say(access, "a" as ObjectId, "Hello")).toEqual({
    refused: "authorization_refused",
  });
});

it("a personal-details answer carries its tickets, and Say and Talk resend the same text with one", async () => {
  const challenge = {
    outcome: "confirm",
    kinds: ["phone_number"],
    reason: "Send it again to confirm.",
    confirmation: "confirm.ticket",
    correction: "correct.ticket",
  };
  const held = () => Response.json({ error: "personal-details", ...challenge }, { status: 422 });
  const { client, sent } = world(held(), held());
  const access: WorldAccess = { credential: observer, scope };
  expect(await client.say(access, "a" as ObjectId, "Call me")).toEqual({
    refused: "personal-details",
    personalDetails: challenge,
  });
  await client.say(access, "a" as ObjectId, "Call me", { personalDetailsTicket: "confirm.ticket" });
  expect(
    sent.map(({ init }) => new Headers(init.headers).get("x-clockgrove-personal-details")),
  ).toEqual([null, "confirm.ticket"]);
  const talk = world(held(), Response.json({ error: "conversation_unavailable" }, { status: 503 }));
  const talking = new ConversationTurns(talk.client, () => access, memoryTurnStore());
  expect(await talking.talk("s1", "Call me")).toEqual({
    refused: "personal-details",
    personalDetails: challenge,
  });
  await talking.talk("s1", "Call me", {}, { personalDetailsTicket: "correct.ticket" });
  expect(
    talk.sent.map(({ init }) => new Headers(init.headers).get("x-clockgrove-personal-details")),
  ).toEqual([null, "correct.ticket"]);
});

it("distinguishes proxy pages from a newer preview refusal without a reason", async () => {
  let body = "";
  const server = createServer((request, response) => {
    if (request.url === "/v1/runtime/visitors/state") {
      response.end(
        JSON.stringify({
          command: {
            version: 1,
            ...scope,
            worldMembershipId: "membership-1",
            personaId: "persona-1",
            partitionRevision: "3",
            routingEpoch: "1",
            authorityEpoch: "1",
          },
        }),
      );
      return;
    }
    response.writeHead(403, {
      "content-type": body.startsWith("{") ? "application/json" : "text/html",
    });
    response.end(body);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing port");
    const client = new WorldClient(`http://127.0.0.1:${address.port}`);
    const preview = () =>
      client.previewVisitor({ scope, credential: observer }, { kind: "move", exit: "north" });
    expect(await preview()).toEqual({ status: "failed", refused: "invalid_answer" });
    body = "<html>Forbidden</html>";
    expect(await preview()).toEqual({ status: "failed", refused: "invalid_answer" });
    body = JSON.stringify({ error: "newer-than-client" });
    expect(await preview()).toEqual({
      status: "refused",
      refusal: { code: "newer-than-client", unknownCode: true, reason: null },
    });
  } finally {
    server.close();
  }
});

it("keeps a newer refusal with its reason on visitor and living answers", async () => {
  const refusal = { code: "newer-than-client", reason: "Wait until the tide turns." };
  const { client } = world(
    Response.json({
      command: {
        version: 1,
        ...scope,
        worldMembershipId: "membership-1",
        personaId: "persona-1",
        partitionRevision: "3",
        routingEpoch: "1",
        authorityEpoch: "1",
      },
    }),
    Response.json({ status: "refused", refusal }),
  );
  expect(
    await client.previewVisitor({ scope, credential: observer }, { kind: "move", exit: "north" }),
  ).toEqual({
    status: "refused",
    refusal: { ...refusal, unknownCode: true },
  });
  const living = new LivingWorldClient({
    async callTool() {
      return {
        structuredContent: { outcome: { status: "refused", ...refusal, refusalId: "trial" } },
      };
    },
  });
  expect(await living.act("token", { action: { kind: "go", exit: "north" } })).toEqual({
    ok: true,
    value: { outcome: { status: "refused", ...refusal, refusalId: "trial", unknownCode: true } },
  });
});

it("previews again when the world moved on, and stops after three tries", async () => {
  const state = () =>
    Response.json({
      command: {
        version: 1,
        ...scope,
        worldMembershipId: "membership-1",
        personaId: "persona-1",
        partitionRevision: "3",
        routingEpoch: "1",
        authorityEpoch: "1",
      },
    });
  const moved = () => Response.json({ error: "world_command_conflict" }, { status: 409 });
  const ask = (client: WorldClient) =>
    client.previewVisitor({ scope, credential: observer }, { kind: "move", exit: "north" });
  const settled = world(state(), moved(), state(), Response.json({ status: "accepted" }));
  expect(await ask(settled.client)).toEqual({ status: "accepted" });
  const restless = world(state(), moved(), state(), moved(), state(), moved());
  expect(await ask(restless.client)).toEqual({
    status: "failed",
    refused: "world_command_conflict",
  });
});

it("a visitor's speech held for personal details returns its tickets and resends with one", async () => {
  const challenge = {
    outcome: "refused",
    kinds: ["password"],
    reason: "That looks like a real password.",
    correction: "correct.ticket",
  };
  const context = () =>
    Response.json({
      command: {
        version: 1,
        ...scope,
        worldMembershipId: "membership-1",
        personaId: "persona-1",
        partitionRevision: "3",
        routingEpoch: "1",
        authorityEpoch: "1",
      },
    });
  const held = () => Response.json({ error: "personal-details", ...challenge }, { status: 422 });
  const { client, sent } = world(context(), held(), context(), held(), context(), held());
  const access: WorldAccess = { credential: observer, scope };
  expect(await client.sayVisitor(access, "hunter2")).toEqual({
    status: "refused",
    refusal: { code: "personal-details", reason: challenge.reason },
    personalDetails: challenge,
  });
  await client.emoteVisitor(access, "hunter2", undefined, {
    personalDetailsTicket: "correct.ticket",
  });
  await client.whisperVisitor(access, "persona-2", "hunter2", undefined, {
    personalDetailsTicket: "correct.ticket",
  });
  // The ticket goes only with the command, never with the context read before it.
  expect(
    sent.map(({ init }) => new Headers(init.headers).get("x-clockgrove-personal-details")),
  ).toEqual([null, null, null, "correct.ticket", null, "correct.ticket"]);
});

it("sends the donor only to gift and returns its rejected receipt", async () => {
  const intentId = "00000000-0000-4000-8000-000000000001";
  vi.spyOn(crypto, "randomUUID").mockReturnValue(intentId);
  const receipt = {
    intentId,
    commandId: `gift:caller:${intentId}`,
    fromObjectId: "source",
    objectId: "dish",
    attribution: { principalId: "caller", personaId: null },
    audience: { kind: "gift", objectId: "dish" },
    status: "rejected",
    reason: "stale",
  };
  const { client, sent } = world(Response.json(receipt, { status: 409 }));
  expect(
    await client.gift(
      { credential: observer, scope },
      "source" as ObjectId,
      "dish" as ObjectId,
      "food",
      "10",
    ),
  ).toEqual(receipt);
  expect(sent.map(({ url, body }) => [url, body])).toEqual([
    [
      "http://local.test/v1/runtime/gift",
      {
        version: 1,
        ...scope,
        intentId,
        fromObjectId: "source",
        objectId: "dish",
        resourceKind: "food",
        expectedRevision: "10",
      },
    ],
  ]);
});

it("sends Influence and Say as typed intents, reports 401 and world_mode_refused, and measures each outcome", async () => {
  vi.spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000001");
  const { client, sent, points } = world(
    Response.json({ error: "world_mode_refused", mode: "read_only" }, { status: 409 }),
    Response.json({ error: "unauthenticated" }, { status: 401 }),
    new Error("offline"),
  );
  const reported: string[] = [];
  const access: WorldAccess = {
    credential: observer,
    scope,
    unauthorized: () => reported.push("unauthorized"),
    worldModeRefused: () => reported.push("world_mode_refused"),
  };
  expect(await client.influence(access, "a" as ObjectId, "water", "10")).toEqual({
    refused: "world_mode_refused",
  });
  expect(await client.say(access, "a" as ObjectId, "Hello")).toEqual({
    refused: "unauthenticated",
  });
  expect(await client.say(access, "a" as ObjectId, "Hello")).toEqual({
    refused: "runtime_unavailable",
  });
  expect(await client.say(undefined, "a" as ObjectId, "Hello")).toEqual({
    refused: "not_signed_in",
  });
  expect(sent.map(({ url, body }) => [url, body])).toEqual([
    [
      "http://local.test/v1/runtime/influence",
      {
        version: 1,
        ...scope,
        intentId: "00000000-0000-4000-8000-000000000001",
        objectId: "a",
        expectedRevision: "10",
        resourceKind: "water",
      },
    ],
    [
      "http://local.test/v1/runtime/say",
      {
        version: 1,
        ...scope,
        messageId: "00000000-0000-4000-8000-000000000001",
        actorId: "a",
        text: "Hello",
      },
    ],
    [
      "http://local.test/v1/runtime/say",
      {
        version: 1,
        ...scope,
        messageId: "00000000-0000-4000-8000-000000000001",
        actorId: "a",
        text: "Hello",
      },
    ],
  ]);
  expect(reported).toEqual(["world_mode_refused", "unauthorized"]);
  expect(points).toEqual([
    "interaction_outcome/refused/1",
    "interaction_outcome/refused/1",
    "interaction_outcome/failed/1",
    "interaction_outcome/failed/1",
  ]);
});

it("reports invalid_answer for an answer it cannot decode and passes a server code through", async () => {
  const { client } = world(
    Response.json({ error: "say_refused" }),
    new Response("oops", { status: 500 }),
    Response.json({ error: "forbidden" }, { status: 403 }),
    Response.json({ unexpected: true }),
  );
  const access: WorldAccess = { credential: observer, scope };
  expect(await client.say(access, "a" as ObjectId, "Hello")).toEqual({
    refused: "invalid_answer",
  });
  expect(await client.say(access, "a" as ObjectId, "Hello")).toEqual({
    refused: "invalid_answer",
  });
  expect(await client.say(access, "a" as ObjectId, "Hello")).toEqual({ refused: "forbidden" });
  expect(await client.influence(access, "a" as ObjectId, "water", "10")).toEqual({
    refused: "invalid_answer",
  });
});

it("answers a viewed-space change as changed, denied or failed, never as a disposition the server did not give", async () => {
  vi.spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000002");
  const { client, sent } = world(
    new Response(null, { status: 204 }),
    new Response(null, { status: 403 }),
    new Response(null, { status: 500 }),
    new Error("offline"),
  );
  const access: WorldAccess = { credential: observer, scope };
  const target = "barn" as SpaceId;
  expect([
    await client.changeViewedSpace(access, target, "a" as ObjectId),
    await client.changeViewedSpace(access, target),
    await client.changeViewedSpace(access, target),
    await client.changeViewedSpace(access, target),
  ]).toEqual(["changed", "denied", "failed", "failed"]);
  expect(sent[0]?.body).toEqual({
    type: "change_viewed_space",
    requestId: "00000000-0000-4000-8000-000000000002",
    scope,
    targetSpaceId: "barn",
    selectedEntityId: "a",
  });
  expect(sent[1]?.body).not.toHaveProperty("selectedEntityId");
});

it("resends an interrupted Talk under the same message ID, shows deltas only provisionally, and settles from the durable outcome", async () => {
  vi.spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000003");
  const { client, sent, points } = world(
    ndjson({ type: "delta", text: "Hel" }, { type: "delta", text: "lo" }),
    Response.json({
      sessionId: "s1",
      messageId: "00000000-0000-4000-8000-000000000003",
      phase: "model_running",
      attempt: 1,
      outcomeCode: null,
    }),
    ndjson({ type: "refused", status: 409, error: "turn_rejected" }),
  );
  const store = memoryTurnStore();
  const turns = new ConversationTurns(client, () => ({ credential: observer, scope }), store);
  const shown: string[] = [];
  const result = await turns.talk("s1", "Hi", {
    onProvisional: (text) => shown.push(`text:${text}`),
    onPhase: (phase) => shown.push(`phase:${phase}`),
    onRecovered: () => shown.push("recovered"),
  });
  expect(result).toEqual({ refused: "turn_rejected" });
  const turn = {
    version: 1,
    ...scope,
    sessionId: "s1",
    messageId: "00000000-0000-4000-8000-000000000003",
    text: "Hi",
  };
  expect(sent.map(({ url, body }) => [url, body])).toEqual([
    ["http://local.test/v1/runtime/talk", turn],
    [
      "http://local.test/v1/runtime/turns/status",
      { version: 1, ...scope, sessionId: "s1", messageId: "00000000-0000-4000-8000-000000000003" },
    ],
    ["http://local.test/v1/runtime/talk", turn],
  ]);
  expect(sent[0]?.init.headers).toMatchObject({ accept: "application/x-ndjson" });
  expect(shown).toEqual([
    "text:Hel",
    "text:Hello",
    "text:",
    "recovered",
    "phase:model_running",
    "text:",
  ]);
  // The settled turn is forgotten; only the durable outcome is measured.
  expect([turns.hasPendingTurn("s1"), store.getItem("clockgrove.pending-turn.s1")]).toEqual([
    false,
    null,
  ]);
  expect(points).toEqual(["interaction_outcome/refused/1"]);
});

it("reuses a hydrated nonempty world status through the public decoder", async () => {
  const { client } = world(
    Response.json({
      version: 1,
      privacyClass: "public_scene",
      ...scope,
      revision: "3",
      clock: {
        simulationTime: "8726460000",
        runState: "paused",
        speed: 60,
        dayLengthMs: "86400000",
        day: "102",
        timeOfDayMs: "60000",
      },
      feed: [
        {
          id: "event",
          simTimeMs: "8726460000",
          kind: "material",
          text: "A resource was offered.",
          sourceEventIds: ["event"],
          category: "resource",
          objectId: null,
        },
      ],
    }),
  );
  const status = await client.readWorldStatus(observer, scope, signal);
  expect(status.feed[0]?.simTimeMs).toBe(8726460000n);
  expect(decodeWorldStatus(status)).toEqual(status);
});

it("sends per-call trace parents and reports the response trace even for a primitive", async () => {
  const parents: (string | string[] | undefined)[] = [];
  const id = "112233445566778899aabbccddeeff00";
  const parent = "00-abcdef1234567890abcdef1234567890-1122334455667788-01";
  const server = createServer((request, response) => {
    parents.push(request.headers.traceparent);
    response.setHeader("traceresponse", `00-${id}-1234567890abcdef-00`);
    if (request.url === "/v1/runtime/flashback/marks")
      response.end(JSON.stringify(marks({ regionId: "meadow" })));
    else if (request.url === "/v1/runtime/world-readiness") response.end("{");
    else if (request.url === "/v1/connection-tickets")
      response.end(
        JSON.stringify({
          ticket: "t.a",
          expiresAt: 1700000030000,
          expiresInMs: 30000,
          authenticationExpiresInMs: 60000,
        }),
      );
    else response.end('{"deleted":true}');
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing port");
    const client = new WorldClient(`http://127.0.0.1:${address.port}`);
    const access = { credential: observer, scope };
    const answer = await client.interact(
      access,
      "/v1/runtime/conversations/delete",
      { sessionId: "s" },
      false,
      { traceparent: parent },
    );
    expect(answer.traceId).toBe(id);
    expect(parents).toEqual([parent]);
    for (const session of ["a", "b"]) {
      expect(await client.deleteConversation(access, session).withTrace()).toEqual({
        value: true,
        traceId: id,
      });
      expect(parents.at(-1)).toMatch(/^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-00$/u);
    }
    expect(parents[1]).not.toBe(parents[2]);
    expect(
      (await connectionTicket(client.origin, scope, observer, { traceparent: parent })).traceId,
    ).toBe(id);
    expect(parents.slice(3)).toEqual([parent]);
    await expect(
      client.readMarks(observer, { version: 1, ...scope, regionId: "orchard" }, signal),
    ).rejects.toMatchObject({ status: 403, traceId: id });
    await expect(client.readDirectory(observer, signal)).rejects.toMatchObject({
      status: 503,
      traceId: id,
    });
    await expect(client.readWorldReadiness(observer, scope, signal)).rejects.toMatchObject({
      status: 503,
      traceId: id,
    });
  } finally {
    server.close();
  }
});

it("decodes what a player's body can do in a turn and its look", () => {
  const abilities = {
    ...{ body: "porter", needs: ["food", "water"], mendedBy: "oil", hands: 2, strength: "great" },
    ...{ reach: "long", senses: ["sight"], mends: ["wood"], tiredness: { limit: 9, restMs: 60 } },
  };
  const answer = {
    ...{ gameId: "game", guestId: "guest", score: 0, turn: 1, outcome: "playing", living: true },
    look: { ok: true, name: "Quay", description: "Wet.", exits: [], entities: [] },
    ...{ light: "ambient", inventory: [], people: [], abilities },
  };
  expect(decodeTurnAnswer(answer).abilities).toEqual(abilities);
  expect(() => decodeTurnAnswer({ ...answer, abilities: { ...abilities, needs: true } })).toThrow(
    ContractDecodeError,
  );
});

it("decodes a refusal code newer than the client, the light and a carried thing as its look entry", () => {
  const reason = "Whatever hums here keeps quiet in the light. Try the dark.";
  const look = { ok: true, name: "Cave", description: "Dark.", exits: [], entities: [] };
  const hammer = { id: "visitor-object-9", name: "Hammer", description: "A heavy iron hammer." };
  const base = {
    ...{ gameId: "game", guestId: "guest", score: 0, turn: 1, outcome: "playing", look },
    people: [],
  };
  const lit = { ...base, light: "lantern" };
  const answer = decodeTurnAnswer({
    ...lit,
    inventory: [hammer],
    refusal: { code: "newer-than-client", reason },
  });
  expect(answer.refusal).toEqual({ code: "newer-than-client", reason, unknownCode: true });
  expect(answer.inventory).toEqual([hammer]);
  expect(answer.light).toBe("lantern");
  expect(() => decodeTurnAnswer({ ...lit, inventory: ["beacon.hammer"] })).toThrow(
    ContractDecodeError,
  );
  for (const light of ["torch", undefined])
    expect(() => decodeTurnAnswer({ ...base, light, inventory: [] })).toThrow(ContractDecodeError);
  const lamp = { ...hammer, id: "lamp", lit: true };
  const lamps = {
    ...lit,
    look: { ...look, entities: [{ ...lamp, lit: false }] },
    inventory: [lamp],
  };
  const unchanged = { code: "light-unchanged", reason: "The lamp is already lit." };
  const lamped = decodeTurnAnswer({ ...lamps, refusal: unchanged });
  expect([lamped.inventory, lamped.look]).toMatchObject([[lamp], { entities: [{ lit: false }] }]);
  expect(lamped.refusal).toEqual(unchanged);
  expect(() => decodeTurnAnswer({ ...lit, inventory: [{ ...lamp, lit: "yes" }] })).toThrow(
    ContractDecodeError,
  );
});

it("decodes how each name reads: proper, with an article, or undeclared", () => {
  const marta = { id: "marta", name: "Marta", kind: "inhabitant", proper: true };
  const lamp = { id: "lamp", name: "lamp", description: "Brass.", article: "a" };
  const rope = { id: "rope", name: "rope", description: "Frayed." };
  const exit = { name: "north", destination: "Bell Hall", destinationArticle: "the" };
  const look = { ok: true, name: "Cave", description: "Dark.", exits: [exit], entities: [lamp] };
  const base = { gameId: "game", guestId: "guest", score: 0, turn: 1, outcome: "playing" };
  const answer = decodeTurnAnswer({
    ...{ ...base, look: { ...look, proper: true }, light: "lantern", people: [marta] },
    ...{ inventory: [rope, lamp], found: [{ id: "rope", name: "rope" }] },
  });
  expect(answer.people).toEqual([marta]);
  expect(answer.look).toMatchObject({ proper: true, exits: [exit], entities: [lamp] });
  expect(answer.inventory).toEqual([rope, lamp]);
  expect(answer.inventory[0]).not.toHaveProperty("proper");
  expect(answer.inventory[0]).not.toHaveProperty("article");
  expect(answer.found?.[0]).toEqual({ id: "rope", name: "rope" });
  const people = (person: object) => ({
    ...base,
    look,
    light: "lantern",
    inventory: [],
    people: [person],
  });
  for (const wrong of [{ proper: false }, { article: 1 }])
    expect(() =>
      decodeTurnAnswer(people({ id: "marta", name: "Marta", kind: "inhabitant", ...wrong })),
    ).toThrow(ContractDecodeError);
});

it("decodes the traces an ordinary game's lit place shows", () => {
  const look = { ok: true, name: "Hall", description: "Soft floor.", exits: [], entities: [] };
  const base = { gameId: "game", guestId: "guest", score: 0, turn: 2, outcome: "playing", look };
  const traces = [
    { kind: "forced", text: "Someone forced the Chest: it is broken, the marks fresh." },
    { kind: "prints", text: "Prints cross the soft ground here, of someone tall." },
  ];
  const answer = { ...base, light: "daylight", inventory: [], people: [] };
  expect(decodeTurnAnswer({ ...answer, traces }).traces).toEqual(traces);
  expect(() => decodeTurnAnswer({ ...answer, traces: [{ kind: "blood", text: "Red." }] })).toThrow(
    ContractDecodeError,
  );
});
