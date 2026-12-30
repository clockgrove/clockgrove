// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2.1
// test-claim: A private-game act others will hear waits for the personal-details door and goes
//   ahead with its confirmation or correction ticket, over HTTP and MCP, while words only its
//   sender hears are judged in the background

// Issue 1939: in a private game, words others will hear wait for the personal-details door; words
// only their sender hears are judged in the background. In-process, with a scripted judge.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShadowDecider } from "@clockgrove/application";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { engineFixture } from "../../../packages/simulator/test/engine-fixture.js";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { openPrivateGames } from "../local/private-games.js";
import { privateGameDefinition } from "../local/world-pack.js";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";
import { moderationShadowPolicy } from "../src/moderation-shadow.js";
import type { PersonalDetailsPort } from "../src/personal-details.js";
import { privateGamePersonalDetailsWorld, type TalkPort } from "../src/private-games.js";

type Port = PersonalDetailsPort<{ readonly principalId: string }>;
type Pick = ShadowDecider["pick"];
const ORIGIN = "https://games.example";
const PHONE = "Call me on 555-0100.";
const TICKET_KEY = "a-test-personal-details-key";
const PASSWORD_LINE = "My bank password is hunter2.";
const CONFIRM_REASON =
  "That looks like a real phone number, home address, email or full name. Send it again to confirm you mean to share it with the players here.";
const ALWAYS_REASON =
  "That looks like a real password or ID number, so nothing was sent or kept. Leave it out and try again.";
const UNAVAILABLE = {
  error: "personal-details-unavailable",
  reason:
    "The check for personal details did not answer, so nothing was sent or kept. Try again in a moment.",
};

const GRUNT = "The Pilot only grunts.";
const PILOT = {
  id: "beacon.pilot",
  placeId: "beacon.gallery",
  persona: "The harbour pilot, who watches the gallery.",
  speech: "Short and gruff.",
  unavailable: GRUNT,
};

/** Answers as the judge would: a kind is a hit when the message holds its scripted detail. */
const scripted: Pick = async ({ state }) => {
  const { message } = JSON.parse(state) as { message: string };
  return {
    status: "completed",
    label: "allow",
    confidence: 0.9,
    answers: { phone_number: message.includes("555-0100"), password: message.includes("hunter2") },
    model: "test/judge",
    latencyMs: 1,
    costMicrousd: 0,
  };
};

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/** A private game served in-process; `port` overrides the scripted personal-details door. */
async function serve(
  port: Partial<Port> & { pick?: Pick } = {},
  kind: "shared" | "cave" | "pilot" = "shared",
  talk?: TalkPort,
) {
  const cave = kind !== "shared";
  const source =
    kind === "cave"
      ? (await engineFixture()).source
      : await lighthouseSource((policy) => ({
          ...policy,
          game: kind === "pilot" ? { characters: [PILOT] } : { visitors: { maximum: 2 } },
        }));
  const { definition } = (await privateGameDefinition(source as never))!;
  const directory = await mkdtemp(join(tmpdir(), "private-game-personal-details-"));
  const { tenantId, worldId, timelineId } = definition.state;
  const pick = port.pick ?? scripted;
  const games = openPrivateGames({
    scope: { tenantId, worldId, timelineId },
    spaces: [...new Set(definition.policy.spaceDefinitions.map((space) => space.id))],
    definition,
    worldId,
    telemetry: {} as never,
    issuers: [],
    keys: {},
    directory,
    now: Date.now,
    personalDetails: {
      world: async () => privateGamePersonalDetailsWorld(definition),
      judges: () => true,
      admit: async () => ({ admitted: true }),
      decider: () => ({ pick }),
      policy: moderationShadowPolicy(JSON.stringify({ modelAlias: "judge", model: "test/judge" })),
      optOut: false,
      secret: TICKET_KEY,
      ...port,
    },
  });
  cleanups.push(async () => {
    await games.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { fetch } = games.bind(
    async () => undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    talk,
  );
  const call = async (route: string, token?: string, body?: object, ticket?: string) => {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (ticket) headers["X-Clockgrove-Personal-Details"] = ticket;
    const response = await fetch(
      new Request(`${ORIGIN}/v1/private-games${route}`, {
        method: body ? "POST" : "GET",
        headers,
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, body: JSON.parse(await response.text()) };
  };
  // A one-visitor game takes no name.
  const ada = (await call("", undefined, cave ? {} : { name: "Ada" })).body;
  const id = `/${ada.answer.gameId}`;
  return { call, fetch, ada, id };
}

/** Ada's game with Bo joined. */
async function together(port: Partial<Port> & { pick?: Pick } = {}) {
  const game = await serve(port);
  const { invitation } = (await game.call(`${game.id}/invitations`, game.ada.token, {})).body;
  const bo = (await game.call("/join", undefined, { invitation, name: "Bo" })).body;
  const act = (body: object, ticket?: string) =>
    game.call(`${game.id}/act`, game.ada.token, body, ticket);
  return { ...game, bo, act };
}

it("holds heard words for a confirmation or correction, in a shared game and a cave", async () => {
  const { act, call, id, bo } = await together();
  const said = await act({ kind: "say", text: PHONE });
  expect(said).toMatchObject({
    status: 422,
    body: { error: "personal-details", outcome: "confirm", reason: CONFIRM_REASON },
  });
  const sent = await act({ kind: "say", text: PHONE }, said.body.confirmation);
  expect([sent.status, sent.body.turn, sent.body.refusal]).toEqual([200, 1, undefined]);
  const heard = (await call(`${id}/perceptions?after=0`, bo.token)).body.perceptions;
  expect(JSON.stringify(heard)).toContain(PHONE);

  const whisper = { kind: "whisper", personId: sent.body.people[0].id, text: PASSWORD_LINE };
  const refused = await act(whisper);
  expect(refused).toMatchObject({
    status: 422,
    body: { error: "personal-details", outcome: "refused", reason: ALWAYS_REASON },
  });
  const corrected = await act(whisper, refused.body.correction);
  expect(corrected.body).toMatchObject({ turn: 2 });
  expect(corrected.body.refusal).toBeUndefined();

  const cave = await serve({}, "cave");
  const talk = { kind: "talk", characterId: "cave.hermit", topic: PHONE };
  expect((await cave.call(`${cave.id}/act`, cave.ada.token, talk)).status).toBe(422);
  // Away from the hermit nobody hears the visitor: the words go ahead, judged in the background.
  const caveAct = (body: object) => cave.call(`${cave.id}/act`, cave.ada.token, body);
  await caveAct({ kind: "pickup", objectId: "cave.key" });
  const alone = await caveAct({ kind: "move", exit: "mouth" });
  expect(alone.body.people).toEqual([]);
  expect((await caveAct({ kind: "say", text: PHONE })).status).toBe(200);
});

it("records nothing of a held act and never logs its words", async () => {
  const { act, call, id, ada, bo } = await together();
  const printed: unknown[] = [];
  for (const level of ["info", "log", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...line) => void printed.push(line));
  const state = () =>
    Promise.all([
      call(id, ada.token),
      call(`${id}/journal`, ada.token),
      call(`${id}/perceptions?after=0`, bo.token),
    ]);
  const before = await state();
  expect((await act({ kind: "say", text: PHONE })).status).toBe(422);
  expect(await state()).toEqual(before);
  expect(JSON.stringify(printed)).not.toContain("555-0100");
});

it("lets an opted-out world's phone through, and holds when admission refuses or the judge is late", async () => {
  const asked: string[][] = [];
  const optedOut = await together({
    optOut: true,
    pick: (request) => {
      asked.push(Object.keys(request.questions ?? {}));
      return scripted(request);
    },
  });
  expect((await optedOut.act({ kind: "say", text: PHONE })).status).toBe(200);
  expect(asked.map((keys) => keys.slice(5))).toEqual([["password", "government_id"]]);

  const count = vi.fn();
  const refused = await together({
    admit: async () => ({ admitted: false, cause: "usage_admission_refused" }),
    count,
  });
  expect(await refused.act({ kind: "say", text: PHONE })).toEqual({
    status: 503,
    body: UNAVAILABLE,
  });
  expect(count).toHaveBeenCalledOnce();

  let asking!: () => void;
  const judging = new Promise<void>((resolve) => (asking = resolve));
  const late = await together({
    pick: () => {
      asking();
      return new Promise(() => undefined);
    },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const answer = late.act({ kind: "say", text: PHONE });
  await judging;
  await vi.advanceTimersByTimeAsync(3000);
  expect(await answer).toEqual({ status: 503, body: UNAVAILABLE });
});

it("keeps a keyed act's ID reserved while the judge decides, so a retry beside it neither judges nor acts", async () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const pick = vi.fn<Pick>(async (request) => {
    await released;
    return scripted(request);
  });
  const { call, id, ada } = await together({ pick });
  const route = `${id}/act?actionId=${crypto.randomUUID()}`;
  const say = { kind: "say", text: "Good evening." };
  const first = call(route, ada.token, say);
  await vi.waitFor(() => expect(pick).toHaveBeenCalledOnce());
  // The retry is answered while the first call's judge is still deciding.
  let again: Awaited<ReturnType<typeof call>> | undefined;
  void call(route, ada.token, say).then((answer) => (again = answer));
  await vi.waitFor(() => expect(again).toBeDefined());
  expect([again!.status, again!.body.error]).toEqual([409, "duplicate-action"]);
  release();
  const done = await first;
  expect([done.status, done.body.turn]).toEqual([200, 1]);
  expect(pick).toHaveBeenCalledOnce();
});

it("answers words nobody else hears at once and logs a seen detail without them", async () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const pick = vi.fn<Pick>(async (request) => {
    await released;
    return scripted(request);
  });
  const work: Promise<unknown>[] = [];
  const { call, id, ada } = await serve({ pick, retain: (done) => work.push(done) });
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const said = await call(`${id}/act`, ada.token, { kind: "say", text: PHONE });
  expect(said.status).not.toBe(422);
  await vi.waitFor(() => expect(pick).toHaveBeenCalledOnce());
  release();
  await Promise.all(work);
  const lines = info.mock.calls.map(([line]) => String(line));
  expect(lines.filter((line) => line.includes("personal-details-seen"))).toHaveLength(1);
  expect(lines.join("")).toContain('"kinds":["phone_number"]');
  expect(lines.join("")).not.toContain("555-0100");
});

it("answers a guest's act over MCP with the door's ticket, and the keyed resend with it goes ahead", async () => {
  const { fetch, ada } = await together();
  const client = new Client(
    { name: "guest", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      fetch: async (url, init) => {
        const answer = await handleGuestMcpRequest(new Request(url, init), {
          games: fetch,
          ownOrigin: ORIGIN,
        });
        if (!(answer instanceof Response)) throw new Error("handed back");
        return answer;
      },
    }),
  );
  cleanups.push(() => client.close());
  const act = async (ticket?: string) => {
    const result = await client.callTool({
      name: "act",
      arguments: {
        gameId: ada.answer.gameId,
        token: ada.token,
        action: { kind: "say", text: PHONE },
        key: "say-phone",
        ...(ticket && { ticket }),
      },
    });
    const [first] = result.content as { text: string }[];
    return { error: result.isError === true, value: JSON.parse(first!.text) };
  };
  const held = await act();
  expect(held).toMatchObject({
    error: true,
    value: { error: "personal-details", outcome: "confirm", reason: CONFIRM_REASON },
  });
  expect(typeof held.value.confirmation).toBe("string");
  const sent = await act(held.value.confirmation);
  expect(sent.error).toBe(false);
  expect(sent.value.turn).toBe(1);
});

it("answers the pack's line, without the held words, when the judge cannot judge a talk to a character", async () => {
  const talk = vi.fn<TalkPort>(async () => ({ text: "Never asked." }));
  const answers = async (admit: Port["admit"]) => {
    const { call, id, ada } = await serve({ admit }, "pilot", talk);
    const act = (body: object) => call(`${id}/act`, ada.token, body);
    await act({ kind: "move", exit: "north" });
    const asked = await act({ kind: "talk", characterId: "beacon.pilot", topic: PHONE });
    const journal = (await call(`${id}/journal`, ada.token)).body.journal;
    return { asked, journal: JSON.stringify(journal) };
  };
  // The world's budget is spent: the judge's call is refused, and the pilot answers the pack's
  // line, journaled as a spent budget's. The words were never judged, so none is kept.
  const spent = await answers(async () => ({ admitted: false, cause: "usage_budget_exhausted" }));
  expect([spent.asked.status, spent.asked.body.speech]).toEqual([
    200,
    [{ speaker: expect.anything(), text: GRUNT }],
  ]);
  expect(spent.journal).toContain(
    '{"text":"The Pilot only grunts.","source":"fallback","why":"budget"}',
  );
  expect(spent.journal).not.toContain("555-0100");
  // An admission that cannot be asked is a failed call's line.
  const failed = await answers(async () => {
    throw new Error("down");
  });
  expect(failed.asked.status).toBe(200);
  expect(failed.journal).toContain('"why":"failed"');
  expect(failed.journal).not.toContain("555-0100");
  expect(talk).not.toHaveBeenCalled();
});
