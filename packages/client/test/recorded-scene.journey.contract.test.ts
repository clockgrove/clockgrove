import {
  type BrowserScope,
  decodeObserverSceneMessage,
  SCENE_PROTOCOL,
  type SceneProjection,
} from "@clockgrove/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { SceneProjectionClient } from "../src/scene-stream.js";
import { sceneSocket as openSceneSocket } from "../src/transport.js";
import recorded from "./fixtures/scene-messages.json" with { type: "json" };
import { sceneSocket } from "./socket-fixture.js";

// Frames the native runtime sent, recorded by `pnpm record:scene-messages`.
const snapshotOf = (frames: string[]) => {
  const message = decodeObserverSceneMessage(JSON.parse(frames.at(-1) ?? ""));
  if (message.type !== "snapshot") throw new Error("recording must end in a snapshot");
  return message;
};
const first = snapshotOf(recorded.connected.frames);
const head = snapshotOf(recorded.head.frames);
const scope: BrowserScope = {
  tenantId: first.tenantId,
  worldId: first.worldId,
  timelineId: first.timelineId,
  spaceId: first.spaceId,
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("converges on recorded runtime frames and recovers its state after a reconnect", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const sockets: ReturnType<typeof sceneSocket>[] = [];
  const seen: [string, SceneProjection | undefined][] = [];
  const client = new SceneProjectionClient(
    scope,
    () => {
      sockets.push(sceneSocket());
      return sockets.at(-1)!.socket;
    },
    (status, _scene, projection) => seen.push([status, projection]),
  );
  await client.connect();
  const [a] = sockets;
  a?.socket.onopen?.();
  expect(JSON.stringify(a?.messages[0])).toBe(recorded.connected.resume);
  for (const frame of recorded.connected.frames) a?.deliver(frame);
  expect(seen.at(-1)).toEqual(["ready", first.payload]);
  for (const frame of recorded.connected.patch) a?.deliver(frame);
  const patched = seen.at(-1)?.[1];
  const patch = decodeObserverSceneMessage(JSON.parse(recorded.connected.patch.at(-1) ?? ""));
  expect([patch.type, seen.at(-1)?.[0], patched?.revision]).toEqual([
    "patch",
    "ready",
    patch.projectionRevision,
  ]);
  expect(patched?.simulationTime).toBeGreaterThan(first.payload.simulationTime);

  a?.socket.onclose?.();
  expect(seen.at(-1)).toEqual(["recovering", patched]);
  await vi.advanceTimersByTimeAsync(749);
  expect(sockets.length).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  const b = sockets[1];
  b?.socket.onopen?.();
  expect(JSON.stringify(b?.messages[0])).toBe(recorded.resumed.resume);
  for (const frame of recorded.resumed.frames) b?.deliver(frame);
  expect(seen.at(-1)).toEqual(["ready", head.payload]);
  await client.disconnect();
});

it("exchanges a fresh token for a ticket at each connect and reconnect, and opens the socket with the ticket alone", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const opened: [string, string[] | undefined][] = [];
  const closers: (() => void)[] = [];
  vi.stubGlobal(
    "WebSocket",
    class {
      protocol = SCENE_PROTOCOL;
      private readonly listeners: (() => void)[] = [];
      constructor(url: URL, protocols?: string[]) {
        opened.push([url.href, protocols]);
        closers.push(() => this.close());
      }
      addEventListener(type: string, listener: () => void) {
        if (type === "close") this.listeners.push(listener);
      }
      close() {
        for (const listener of this.listeners) listener();
      }
    },
  );
  let issued = 0;
  const credential = vi.fn(async () => `token-${++issued}`);
  const ticket = (name: string, life: number) => ({ ticket: name, expiresAt: Date.now() + life });
  // A refused (expired) token, then a ticket; on reconnect a ticket about to expire, then a fresh one.
  const answers = [
    [401, { error: "authentication_refused", reason: "expired" }],
    [200, ticket("t.a", 30_000)],
    [200, ticket("t.b", 4_000)],
    [200, ticket("t.c", 30_000)],
  ] as const;
  const exchanges: unknown[] = [];
  const fetch = vi.fn(async (url: URL | string | Request, init: RequestInit = {}) => {
    exchanges.push([
      String(url),
      (init.headers as Record<string, string>).authorization,
      init.body,
    ]);
    const [status, body] = answers[exchanges.length - 1] ?? [500, {}];
    return { ok: status === 200, status, json: async () => body } as Response;
  });
  const client = new SceneProjectionClient(
    scope,
    () => openSceneSocket(scope, credential, "http://local.test:5173", { fetch }),
    () => undefined,
  );
  await client.connect();
  closers[0]?.();
  await vi.advanceTimersByTimeAsync(750);
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  const exchange = (token: string) => [
    "http://local.test:5173/v1/connection-tickets",
    `Bearer ${token}`,
    JSON.stringify(scope),
  ];
  expect(exchanges).toEqual(["token-1", "token-2", "token-3", "token-4"].map(exchange));
  const url = new URL(opened[0]?.[0] ?? "");
  expect([url.protocol, url.host, url.pathname, url.username, url.password]).toEqual([
    "ws:",
    "local.test:5173",
    "/v1/projection",
    "",
    "",
  ]);
  expect(Object.fromEntries(url.searchParams)).toEqual(scope);
  expect([...url.searchParams.keys()].length).toBe(4);
  expect(opened).toEqual([
    [url.href, [SCENE_PROTOCOL, "clockgrove.ticket.t.a"]],
    [url.href, [SCENE_PROTOCOL, "clockgrove.ticket.t.c"]],
  ]);
  expect(JSON.stringify(opened)).not.toContain("token-");
  await client.disconnect();
});
