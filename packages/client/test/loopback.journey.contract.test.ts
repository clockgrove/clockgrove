import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import {
  decodeObserverSceneMessage,
  encodeSceneConnectionControl,
  type LoopbackSceneSource,
  loopbackTransport,
  SCENE_PROTOCOL,
  SCENE_RECOVERY,
  type SceneProjection,
  SceneProjectionClient,
  webSocketTransport,
} from "../src/index.js";
import recorded from "./fixtures/scene-messages.json" with { type: "json" };

const { WebSocketServer } = createRequire(import.meta.url)("ws");
const snapshot = (frames: string[]) => {
  const message = decodeObserverSceneMessage(JSON.parse(frames.at(-1)!));
  if (message.type !== "snapshot") throw new Error("expected recorded snapshot");
  return message.payload;
};
const first = snapshot(recorded.connected.frames);
const head = snapshot(recorded.head.frames);
const scope = {
  tenantId: first.tenantId,
  worldId: first.worldId,
  timelineId: first.timelineId,
  spaceId: first.spaceId,
};
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.useRealTimers();
});

it("converges on the identical recorded runtime projection through loopback and a real WebSocket", async () => {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  server.on(
    "connection",
    (socket: {
      on(event: string, handler: (data: Buffer) => void): void;
      send(data: string): void;
    }) => {
      socket.on("message", (data) => {
        if (JSON.parse(data.toString()).type === "resume")
          for (const frame of recorded.head.frames) socket.send(frame);
      });
    },
  );
  let observer: Parameters<LoopbackSceneSource["observe"]>[1] | undefined;
  let released = 0;
  const source: LoopbackSceneSource = {
    observe(_scope, next) {
      observer = next;
      next.projection(first);
      return () => {
        observer = undefined;
        released++;
      };
    },
  };
  let local: SceneProjection | undefined;
  let remote: SceneProjection | undefined;
  const a = new SceneProjectionClient(
    scope,
    async () => loopbackTransport(source, scope),
    (_status, _scene, projection) => {
      local = projection;
    },
  );
  const b = new SceneProjectionClient(
    scope,
    () => webSocketTransport(new URL(`ws://127.0.0.1:${server.address().port}`), [SCENE_PROTOCOL]),
    (_status, _scene, projection) => {
      remote = projection;
    },
  );
  cleanup.push(() => {
    a.disconnect();
    b.disconnect();
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  await Promise.all([a.connect(), b.connect()]);
  await expect.poll(() => local?.revision).toBe(first.revision);
  observer!.projection(head);
  await expect.poll(() => remote).toEqual(head);
  expect(local).toEqual(head);
  expect(local).toEqual(remote);
  a.disconnect();
  expect(released).toBe(1);
  await a.connect();
  await expect.poll(() => local?.revision).toBe(first.revision);
  a.disconnect();
  expect(released).toBe(2);
});

it("bounds unacknowledged delivery to the latest snapshot and releases failed or closed sources", async () => {
  let observer: Parameters<LoopbackSceneSource["observe"]>[1] | undefined;
  let released = 0;
  const source: LoopbackSceneSource = {
    observe(_scope, next) {
      observer = next;
      next.projection(first);
      return () => {
        released++;
      };
    },
  };
  const socket = loopbackTransport(source, scope);
  const frames: string[] = [];
  socket.onmessage = ({ data }) => frames.push(data);
  await Promise.resolve();
  const resume = encodeSceneConnectionControl({
    protocolVersion: 1,
    type: "resume",
    lastAppliedRevision: null,
  });
  socket.send(resume);
  observer!.projection(head);
  observer!.projection(head);
  expect(frames).toHaveLength(1);
  socket.send(
    encodeSceneConnectionControl({
      protocolVersion: 1,
      type: "ack",
      revision: first.revision,
      connectionVersion: 1,
    }),
  );
  expect(decodeObserverSceneMessage(JSON.parse(frames[1]!))).toMatchObject({
    type: "snapshot",
    payload: head,
  });
  socket.send(
    encodeSceneConnectionControl({
      protocolVersion: 1,
      type: "ack",
      revision: head.revision,
      connectionVersion: 1,
    }),
  );
  observer!.projection(head);
  expect(frames).toHaveLength(2);
  observer!.projection({ ...head, audienceHash: "new-audience" });
  expect(frames).toHaveLength(3);
  socket.send(resume);
  expect(frames).toHaveLength(4);
  observer!.projection({ ...head, spaceId: "wrong" as SceneProjection["spaceId"] });
  await socket.closed;
  expect(released).toBe(1);
  const count = frames.length;
  observer!.projection(first);
  socket.close();
  expect(frames).toHaveLength(count);
  expect(released).toBe(1);
  const early = loopbackTransport(source, scope);
  early.close();
  await early.closed;
  await Promise.resolve();
  expect(released).toBe(1);
  const broken = loopbackTransport(
    {
      observe() {
        throw new Error("source failed");
      },
    },
    scope,
  );
  const controls: string[] = [];
  broken.onmessage = ({ data }) => controls.push(data);
  await Promise.resolve();
  broken.send(resume);
  await broken.closed;
  expect(controls.map((data) => JSON.parse(data))).toEqual([
    { protocolVersion: 1, type: "disconnect", reason: "internal_error" },
  ]);
  const incompatible = loopbackTransport(source, scope);
  incompatible.onmessage = ({ data }) => controls.push(data);
  await Promise.resolve();
  incompatible.send(
    JSON.stringify({ protocolVersion: 2, type: "resume", lastAppliedRevision: null }),
  );
  await incompatible.closed;
  expect(JSON.parse(controls.at(-1)!)).toEqual({
    protocolVersion: 1,
    type: "disconnect",
    reason: "unsupported_protocol",
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const slow = loopbackTransport(source, scope);
  slow.onmessage = ({ data }) => controls.push(data);
  await Promise.resolve();
  slow.send(resume);
  await vi.advanceTimersByTimeAsync(SCENE_RECOVERY.requestTimeoutMs);
  await slow.closed;
  expect(JSON.parse(controls.at(-1)!)).toEqual({
    protocolVersion: 1,
    type: "recovery",
    reason: "backpressure",
  });
  expect(released).toBe(2);
});

it("preserves completed scenes without backpressure and reports terminal source failure", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let listener: Parameters<LoopbackSceneSource["observe"]>[1];
  let released = 0;
  const socket = loopbackTransport(
    {
      observe(_scope, next) {
        listener = next;
        next.projection(first);
        return () => {
          released++;
        };
      },
    },
    scope,
  );
  const frames: string[] = [];
  socket.onmessage = ({ data }) => frames.push(data);
  await Promise.resolve();
  const resume = encodeSceneConnectionControl({
    protocolVersion: 1,
    type: "resume",
    lastAppliedRevision: null,
  });
  socket.send(resume);
  listener!.ended("completed");
  expect(released).toBe(1);
  await vi.advanceTimersByTimeAsync(SCENE_RECOVERY.requestTimeoutMs);
  expect(frames).toHaveLength(1);
  socket.send(resume);
  expect(frames).toHaveLength(2);
  expect(decodeObserverSceneMessage(JSON.parse(frames[1]!))).toMatchObject({
    type: "snapshot",
    payload: first,
  });
  socket.close();
  await socket.closed;
  expect(released).toBe(1);
  const failed = loopbackTransport(
    {
      observe(_scope, next) {
        next.ended("failed");
        return () => {};
      },
    },
    scope,
  );
  failed.onmessage = ({ data }) => frames.push(data);
  await Promise.resolve();
  failed.send(resume);
  await failed.closed;
  expect(JSON.parse(frames.at(-1)!)).toEqual({
    protocolVersion: 1,
    type: "disconnect",
    reason: "internal_error",
  });
});
