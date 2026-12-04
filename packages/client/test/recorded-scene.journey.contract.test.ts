import {
  type BrowserScope,
  decodeObserverSceneMessage,
  SCENE_PROTOCOL,
  type SceneProjection,
} from "@clockgrove/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { connectionTicket } from "../src/credentials.js";
import { SCENE_OPEN_TIMEOUT_MS, SceneProjectionClient } from "../src/scene-stream.js";
import { sceneSocket as openSceneSocket } from "../src/transport.js";
import { ApiRefusal } from "../src/world-client.js";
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
  const ticket = (name: string, life: number) => ({
    ticket: name,
    expiresAt: Date.now() + life,
    expiresInMs: life,
    authenticationExpiresInMs: 600_000,
  });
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

// A WebSocket stand-in recording each socket opened, the frames sent on it and whether it closed.
function stubWebSocket() {
  const opened: string[][] = [];
  const sockets: {
    sent: string[];
    closed: boolean;
    fire: (type: string, event?: { data: string }) => void;
  }[] = [];
  vi.stubGlobal(
    "WebSocket",
    class {
      protocol = SCENE_PROTOCOL;
      private readonly listeners: [string, (event?: { data: string }) => void][] = [];
      private readonly state = {
        sent: [] as string[],
        closed: false,
        fire: (type: string, event?: { data: string }) => {
          for (const [kind, listener] of this.listeners) if (kind === type) listener(event);
        },
      };
      constructor(_url: URL, protocols: string[] = []) {
        opened.push(protocols);
        sockets.push(this.state);
      }
      addEventListener(type: string, listener: (event?: { data: string }) => void) {
        this.listeners.push([type, listener]);
      }
      send(data: string) {
        this.state.sent.push(data);
      }
      close() {
        this.state.closed = true;
        this.state.fire("close");
      }
    },
  );
  return { opened, sockets };
}

it("reconnects with a fresh token 5 s before its authentication expires, and at once when the server says it has", async () => {
  vi.useFakeTimers();
  const { sockets } = stubWebSocket();
  let issued = 0;
  const credential = vi.fn(async () => `token-${++issued}`);
  const ticket = {
    ticket: "t.a",
    expiresAt: Date.now() + 30_000,
    expiresInMs: 30_000,
    authenticationExpiresInMs: 60_000,
  };
  const fetch = answering([200, ticket], [200, ticket], [200, ticket]);
  const states: string[] = [];
  const client = new SceneProjectionClient(
    scope,
    (signal) => openSceneSocket(scope, credential, "http://local.test:5173", { fetch, signal }),
    (status) => states.push(status),
  );
  // Opens a socket and delivers the recorded snapshot, answering its resume.
  const serve = (index: number) => {
    sockets[index]?.fire("open");
    for (const data of recorded.connected.frames) sockets[index]?.fire("message", { data });
    return JSON.parse(sockets[index]?.sent[0] ?? "{}").lastAppliedRevision;
  };
  await client.connect();
  expect(serve(0)).toBe(null);
  await vi.advanceTimersByTimeAsync(54_999);
  expect([fetch.mock.calls.length, sockets.length]).toEqual([1, 1]);
  await vi.advanceTimersByTimeAsync(1);
  expect([credential.mock.calls.length, sockets.length, sockets[0]?.closed]).toEqual([2, 2, true]);
  expect(serve(1)).toBe(String(first.payload.revision));
  sockets[1]?.fire("message", {
    data: JSON.stringify({
      protocolVersion: 1,
      type: "disconnect",
      reason: "authentication_expired",
    }),
  });
  await vi.advanceTimersByTimeAsync(0);
  expect([credential.mock.calls.length, sockets.length, serve(2)]).toEqual([
    3,
    3,
    String(first.payload.revision),
  ]);
  // Each renewal keeps the scene, recovering until the new socket delivers.
  expect(states).toEqual([
    "connecting",
    "connecting",
    "ready",
    "recovering",
    "ready",
    "recovering",
    "ready",
  ]);
  await client.disconnect();
});

it("measures a ticket's life from the exchange, so a device clock ahead of the server's still connects", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { opened } = stubWebSocket();
  // The device clock is a minute ahead: by its reading the server's `expiresAt` has passed already.
  vi.setSystemTime(Date.now() + 60_000);
  const fetch = vi.fn(
    async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          ticket: "t.a",
          expiresAt: 1_030_000,
          expiresInMs: 30_000,
          authenticationExpiresInMs: 600_000,
        }),
      }) as Response,
  );
  const states: string[] = [];
  const client = new SceneProjectionClient(
    scope,
    (signal) =>
      openSceneSocket(scope, async () => "token", "http://local.test:5173", { fetch, signal }),
    (status) => states.push(status),
  );
  await client.connect();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(opened).toEqual([[SCENE_PROTOCOL, "clockgrove.ticket.t.a"]]);
  expect(states).toEqual(["connecting"]);
  await client.disconnect();
});

it("bounds a stalled ticket exchange by the open timeout, and a disconnect aborts one in flight", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const { opened } = stubWebSocket();
  const aborted: boolean[] = [];
  // Every exchange stalls until its signal aborts.
  const fetch = vi.fn(
    (_url: URL | string | Request, init: RequestInit = {}) =>
      new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => {
          aborted.push(true);
          reject(init.signal?.reason);
        }),
      ),
  );
  const states: string[] = [];
  const client = new SceneProjectionClient(
    scope,
    (signal) =>
      openSceneSocket(scope, async () => "token", "http://local.test:5173", { fetch, signal }),
    (status) => states.push(status),
  );
  const connecting = client.connect();
  await vi.advanceTimersByTimeAsync(SCENE_OPEN_TIMEOUT_MS - 1);
  expect([states, aborted.length]).toEqual([["connecting"], 0]);
  await vi.advanceTimersByTimeAsync(1);
  await connecting;
  // The stalled exchange is a loss: aborted, and a reconnect is scheduled.
  expect([states, aborted.length]).toEqual([["connecting", "recovering"], 1]);
  await vi.advanceTimersByTimeAsync(750);
  expect(fetch).toHaveBeenCalledTimes(2);
  await client.disconnect();
  await vi.advanceTimersByTimeAsync(SCENE_OPEN_TIMEOUT_MS * 2);
  // The disconnect aborted the second exchange at once: no retries, no socket opened.
  expect([aborted.length, fetch.mock.calls.length, opened]).toEqual([2, 2, []]);
});

// An exchange answering each status in turn, then 500.
function answering(...answers: (readonly [number, object])[]) {
  return vi.fn(async () => {
    const [status, body] = answers.shift() ?? [500, {}];
    return { ok: status === 200, status, json: async () => body } as Response;
  });
}

it.each([
  [
    "a 401 after the fresh-token retry",
    [
      [401, { error: "authentication_refused", reason: "token-expired" }],
      [401, { error: "authentication_refused", reason: "membership-banned" }],
    ] as const,
  ],
  [
    "a 401 membership-banned, final without a fresh-token retry",
    [[401, { error: "authentication_refused", reason: "membership-banned" }]] as const,
  ],
  ["a 403", [[403, { error: "forbidden" }]] as const],
])(
  "ends the scene as authorization_lost on %s from the exchange, with no reconnect and no socket",
  async (_name, answers) => {
    vi.useFakeTimers();
    const { opened } = stubWebSocket();
    const fetch = answering(...answers);
    const credential = vi.fn(async () => "token");
    const states: string[] = [];
    const client = new SceneProjectionClient(
      scope,
      (signal) => openSceneSocket(scope, credential, "http://local.test:5173", { fetch, signal }),
      (status) => states.push(status),
    );
    await client.connect();
    await vi.advanceTimersByTimeAsync(SCENE_OPEN_TIMEOUT_MS * 4);
    expect([states, credential.mock.calls.length, fetch.mock.calls.length, opened]).toEqual([
      ["connecting", "authorization_lost"],
      answers.length,
      answers.length,
      [],
    ]);
    await client.disconnect();
  },
);

it("carries the exchange's refusal reason, so a ban is told from an expired token", async () => {
  const refused = (reason: string) =>
    connectionTicket("http://local.test:5173", scope, async () => "token", {
      fetch: answering(
        [401, { error: "authentication_refused", reason: "token-expired" }],
        [401, { error: "authentication_refused", reason }],
      ),
    }).catch((error: unknown) => error);
  const banned = await refused("membership-banned");
  const expired = await refused("token-expired");
  expect(banned).toBeInstanceOf(ApiRefusal);
  expect([(banned as ApiRefusal).status, (banned as ApiRefusal).reason]).toEqual([
    401,
    "membership-banned",
  ]);
  expect((expired as ApiRefusal).reason).toBe("token-expired");
});

it("retries a 401 issuer-unavailable like a 503 and recovers, never authorization_lost", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const { opened } = stubWebSocket();
  const unavailable = [
    401,
    { error: "authentication_refused", reason: "issuer-unavailable" },
  ] as const;
  const fetch = answering(unavailable, unavailable, unavailable, [
    200,
    {
      ticket: "t.a",
      expiresAt: Date.now() + 30_000,
      expiresInMs: 30_000,
      authenticationExpiresInMs: 600_000,
    },
  ]);
  const states: string[] = [];
  const client = new SceneProjectionClient(
    scope,
    (signal) =>
      openSceneSocket(scope, async () => "token", "http://local.test:5173", { fetch, signal }),
    (status) => states.push(status),
  );
  const connecting = client.connect();
  // The exchange waits out its retries, then the scene recovers and reconnects.
  await vi.advanceTimersByTimeAsync(3_000);
  await connecting;
  expect(states).toEqual(["connecting", "recovering"]);
  await vi.advanceTimersByTimeAsync(SCENE_OPEN_TIMEOUT_MS);
  expect([states.includes("authorization_lost"), fetch.mock.calls.length, opened]).toEqual([
    false,
    4,
    [[SCENE_PROTOCOL, "clockgrove.ticket.t.a"]],
  ]);
  await client.disconnect();
});

it("settles connect when the credential provider stalls, at the open timeout and on disconnect", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const { opened } = stubWebSocket();
  const fetch = vi.fn();
  // The provider never answers, as while an identity provider's session refresh hangs.
  const credential = vi.fn(() => new Promise<string>(() => undefined));
  const states: string[] = [];
  const client = new SceneProjectionClient(
    scope,
    (signal) => openSceneSocket(scope, credential, "http://local.test:5173", { fetch, signal }),
    (status) => states.push(status),
  );
  let settled = false;
  const connecting = client.connect().then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(SCENE_OPEN_TIMEOUT_MS);
  await connecting;
  expect([settled, states]).toEqual([true, ["connecting", "recovering"]]);
  await vi.advanceTimersByTimeAsync(750);
  expect(credential).toHaveBeenCalledTimes(2);
  await client.disconnect();
  await vi.advanceTimersByTimeAsync(SCENE_OPEN_TIMEOUT_MS * 2);
  expect([credential.mock.calls.length, fetch.mock.calls.length, opened]).toEqual([2, 0, []]);
});
