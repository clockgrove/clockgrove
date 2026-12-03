import {
  type BrowserScope,
  decodeObserverSceneMessage,
  SCENE_CREDENTIAL_PREFIX,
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
  // The runtime's snapshot omits empty `effects`; its patches always carry `set_effects`.
  expect(seen.at(-1)).toEqual(["ready", { effects: [], ...head.payload }]);
  await client.disconnect();
});

it("opens the browser socket with the scope in the URL and the credential only as a protocol", () => {
  const opened: [string, string[] | undefined][] = [];
  vi.stubGlobal(
    "WebSocket",
    class {
      protocol = SCENE_PROTOCOL;
      constructor(url: URL, protocols?: string[]) {
        opened.push([url.href, protocols]);
      }
      addEventListener() {}
    },
  );
  openSceneSocket(scope, "reader-secret", "http://local.test:5173");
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
  expect(opened).toEqual([[url.href, [SCENE_PROTOCOL, `${SCENE_CREDENTIAL_PREFIX}reader-secret`]]]);
  expect(url.href).not.toContain("reader-secret");
});
