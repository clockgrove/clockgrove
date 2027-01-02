import { decodeBrowserScope, decodeSayReceipt } from "@clockgrove/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { parseCommand, runTextClient, TEXT_CLIENT_HELP } from "../text/text-client.js";
import recorded from "./fixtures/scene-messages.json" with { type: "json" };
import { sceneSocket } from "./socket-fixture.js";

// The fixture world's recorded frames, as the native runtime sent them (`pnpm record:scene-messages`).
const recordedScope = JSON.parse(recorded.connected.frames.at(-1) ?? "");
const scope = decodeBrowserScope({
  tenantId: recordedScope.tenantId,
  worldId: recordedScope.worldId,
  timelineId: recordedScope.timelineId,
  spaceId: recordedScope.spaceId,
});
const ACTOR_LINES = (master: string) => [
  "Actors:",
  "  beacon.cistern [reactive] at 200,100: still; can inspect, history, influence",
  "  beacon.lamp [inspectable] at 300,100: still; can inspect, history",
  "  beacon.larder [reactive] at 100,100: still; can inspect, history, influence",
  `  beacon.master [cognitive] at ${master}; can inspect, history, why; may not talk (conversation_not_permitted)`,
  "  beacon.pilot [cognitive] at 20,20: still; can inspect, history; may not talk (conversation_not_permitted)",
];
const SPACES = [
  "Spaces:",
  "  * beacon.hall (here): beacon.cistern, beacon.lamp, beacon.larder, beacon.master, beacon.pilot",
  "  - hall in beacon.hall",
];

afterEach(() => vi.restoreAllMocks());

it("prints the fixture world's recorded scene and round-trips one say command", async () => {
  vi.spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000001");
  expect(
    ["home", "residents fixture.keeper", "ecology", "journal", "tasks fixture-run", "settings"].map(
      parseCommand,
    ),
  ).toEqual([
    { kind: "home" },
    { kind: "residents", actorId: "fixture.keeper" },
    { kind: "ecology" },
    { kind: "journal" },
    { kind: "tasks", applicationRunId: "fixture-run" },
    { kind: "settings" },
  ]);
  expect(
    TEXT_CLIENT_HELP.split("\n").filter((line) =>
      /^ {2}(home|residents|ecology|journal|tasks|settings)(?: |$)/u.test(line),
    ),
  ).toEqual([
    "  residents <actorId> [beforeSequence] read a resident life history; IDs may be JSON strings",
    "  ecology                              read public weather, resources, vegetation and envelope status",
    "  home                                 read the world directory and current world status",
    "  journal [afterEventId]               read the feed and away summary without marking it read",
    "  tasks <applicationRunId>              read an authorized authoring workflow and its evidence",
    "  settings [consent <actorId> <sessionId> | mute <actorId> [sessionId]]",
  ]);
  const printed: string[] = [];
  const sockets: ReturnType<typeof sceneSocket>[] = [];
  const sent: unknown[] = [];
  const receipt = {
    type: "public_say",
    speech: {
      type: "public_speech",
      messageId: "00000000-0000-4000-8000-000000000001",
      scope,
      speakerId: "beacon.master",
      text: "hello",
      sentAt: "2026-12-02T09:21:00.000Z",
    },
    attribution: { principalId: "principal-observer", personaId: null },
  };
  expect(decodeSayReceipt(receipt).speech.text).toBe("hello");
  let typed: (line: string) => void = () => undefined;
  const typedLine = new Promise<string>((resolve) => {
    typed = resolve;
  });
  const client = await runTextClient({
    origin: "http://127.0.0.1:5173",
    credential: async () => "observer-secret",
    scope,
    input: (async function* () {
      yield await typedLine;
    })(),
    output: { write: (text: string) => printed.push(text) },
    openSocket: () => {
      sockets.push(sceneSocket());
      return sockets[0]!.socket;
    },
    fetch: (async (url: URL, init: RequestInit) => {
      const auth = new Headers(init.headers).get("authorization");
      sent.push({
        url: String(url),
        method: init.method,
        auth,
        body: JSON.parse(String(init.body)),
      });
      return Response.json(receipt);
    }) as typeof fetch,
  });
  const [socket] = sockets;
  socket?.socket.onopen?.();
  for (const frame of [...recorded.connected.frames, ...recorded.connected.patch])
    socket?.deliver(frame);
  expect(printed.join("").split("\n")).toEqual([
    "status: connecting",
    "Scene beacon.hall, revision 0, clock 00:01:40 (100000 ms simulated), rain 0",
    ...SPACES,
    "Happening:",
    "  nothing visible",
    ...ACTOR_LINES("10,20: still"),
    "Scene beacon.hall, revision 25, clock 00:03:40 (220000 ms simulated), rain 0",
    ...SPACES,
    "Happening:",
    "  beacon.master stopped walking at 00:02:40",
    "  beacon.master is doing seek-water at its target",
    ...ACTOR_LINES("200,100: arrived"),
    "",
  ]);

  printed.length = 0;
  typed("say beacon.master hello");
  await client.done;
  expect(sent).toEqual([
    {
      url: "http://127.0.0.1:5173/v1/runtime/say",
      method: "POST",
      auth: "Bearer observer-secret",
      body: {
        version: 1,
        ...scope,
        messageId: "00000000-0000-4000-8000-000000000001",
        actorId: "beacon.master",
        text: "hello",
      },
    },
  ]);
  expect(printed).toEqual([
    'beacon.master said "hello" (message 00000000-0000-4000-8000-000000000001, by principal-observer)\n',
  ]);
  await client.stop();
  expect(socket?.close).toHaveBeenCalledOnce();
});

it("keeps the socket for a nested region and opens one for another authority space", async () => {
  vi.spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000002");
  const printed: string[] = [];
  const opened: string[] = [];
  const sockets: ReturnType<typeof sceneSocket>[] = [];
  const targets: unknown[] = [];
  const lines = ["go hall", "go beacon.yard"];
  const client = await runTextClient({
    origin: "http://127.0.0.1:5173",
    credential: async () => "observer-secret",
    scope,
    input: (async function* () {
      yield* lines;
    })(),
    output: { write: (text: string) => printed.push(text) },
    openSocket: (next) => {
      opened.push(next.spaceId);
      sockets.push(sceneSocket());
      return sockets.at(-1)!.socket;
    },
    fetch: (async (_url: URL, init: RequestInit) => {
      targets.push(JSON.parse(String(init.body)).targetSpaceId);
      return new Response(null, { status: 204 });
    }) as typeof fetch,
  });
  const [socket] = sockets;
  socket?.socket.onopen?.();
  for (const frame of recorded.connected.frames) socket?.deliver(frame);
  printed.length = 0;
  await client.done;
  expect(targets).toEqual(["hall", "beacon.yard"]);
  expect(opened).toEqual(["beacon.hall", "beacon.yard"]);
  expect(printed.join("").split("\n").slice(0, 2)).toEqual([
    "go hall: changed; viewing hall on the beacon.hall feed",
    "go beacon.yard: changed; connecting to beacon.yard",
  ]);
  expect(socket?.close).toHaveBeenCalledOnce();
  await client.stop();
});
