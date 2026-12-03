import * as scene from "@clockgrove/contracts/client";
import { afterEach, expect, it, vi } from "vitest";
import { SceneProjectionClient } from "../src/scene-stream.js";
import {
  ackMessage,
  later,
  patch,
  resumeMessage,
  scope,
  snapshot,
  snapshotAt,
} from "./convergence-fixture.js";
import { sceneSocket } from "./socket-fixture.js";

afterEach(() => vi.useRealTimers());

it("commits before notification and fences retired transport work", async () => {
  vi.useFakeTimers();
  const wire = sceneSocket();
  const successor = sceneSocket();
  const closed = Promise.withResolvers<void>();
  const retiring = { ...wire.socket, closed: closed.promise };
  const open = vi.fn().mockReturnValueOnce(retiring).mockReturnValue(successor.socket);
  let reconnected: Promise<void> | undefined;
  const client = new SceneProjectionClient(scope, open, (_status, _scene, projection) => {
    if (projection?.revision === 9007199254741100n && !reconnected) reconnected = client.connect();
  });
  await client.connect();
  retiring.onopen?.();
  const obsoleteMessage = retiring.onmessage;
  const obsoleteFailure = retiring.onerror;
  const patchWire = scene.encodeObserverSceneMessage(
    scene.decodeObserverSceneMessage(later(1008n)),
  );
  const decode = vi.spyOn(scene, "decodeObserverSceneMessage");
  obsoleteMessage?.({ data: scene.encodeObserverSceneMessage(snapshot) });
  expect(decode.mock.calls.length).toBe(1);
  obsoleteMessage?.({
    data: scene.encodeObserverSceneMessage({
      ...snapshot,
      payload: { ...snapshot.payload, revision: 9007199254741100n },
      projectionRevision: 9007199254741100n,
    }),
  });
  // A new transport's resume reads the already committed endpoint.
  await vi.advanceTimersByTimeAsync(32000);
  expect(open.mock.calls.length).toBe(1);
  closed.resolve();
  await reconnected;
  successor.socket.onopen?.();
  expect(JSON.stringify(successor.messages.at(-1))).toBe(
    '{"protocolVersion":1,"type":"resume","lastAppliedRevision":"9007199254741100","assetManifestVersion":3}',
  );
  obsoleteFailure?.();
  obsoleteMessage?.({ data: "invalid" });
  expect(open.mock.calls.length).toBe(2);
  expect(successor.close.mock.calls.length).toBe(0);
  successor.deliver(patchWire);
  expect(decode.mock.calls.length).toBe(3);
  decode.mockRestore();
  await client.disconnect();
  await vi.advanceTimersByTimeAsync(32000);
  expect(open.mock.calls.length).toBe(2);
  const losses: ReturnType<typeof sceneSocket>[] = [];
  const lossStatuses: string[] = [];
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  const bounded = new SceneProjectionClient(
    scope,
    () => {
      const socket = sceneSocket();
      losses.push(socket);
      return socket.socket;
    },
    (status) => lossStatuses.push(status),
  );
  await bounded.connect();
  for (const [index, delay] of [750, 1500, 3000, 6000, 12000].entries()) {
    losses[index]?.socket.onerror?.();
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(losses.length).toBe(index + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(losses.length).toBe(index + 2);
  }
  losses[5]?.socket.onclose?.();
  expect(lossStatuses.join(",")).toBe(
    "connecting,recovering,connecting,recovering,connecting,recovering,connecting,recovering,connecting,recovering,connecting,unavailable",
  );
  await vi.advanceTimersByTimeAsync(32000);
  expect(losses.length).toBe(6);
  random.mockRestore();
  await bounded.disconnect();
});

it("waits out an older server with delay-capped reconnects and fails a newer one at once", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  const sockets: ReturnType<typeof sceneSocket>[] = [];
  const statuses: string[] = [];
  const client = new SceneProjectionClient(
    scope,
    () => {
      sockets.push(sceneSocket());
      return sockets.at(-1)!.socket;
    },
    (status) => statuses.push(status),
  );
  const versioned = (projectionVersion: number) =>
    JSON.stringify({
      ...JSON.parse(scene.encodeObserverSceneMessage(snapshot)),
      payload: {
        ...JSON.parse(scene.encodeObserverSceneMessage(snapshot)).payload,
        compatibility: { ...snapshot.payload.compatibility, projectionVersion },
      },
    });
  await client.connect();
  for (const [index, delay] of [1000, 2000, 4000, 8000, 16000, 16000, 16000, 16000].entries()) {
    sockets[index]?.socket.onopen?.();
    sockets[index]?.deliver(versioned(0));
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(sockets.length).toBe(index + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets.length).toBe(index + 2);
  }
  expect(new Set(statuses.slice(1))).toEqual(new Set(["connecting", "recovering"]));
  sockets.at(-1)?.socket.onopen?.();
  sockets.at(-1)?.deliver(scene.encodeObserverSceneMessage(snapshot));
  expect(statuses.at(-1)).toBe("ready");
  sockets.at(-1)?.deliver(versioned(3));
  expect(statuses.at(-1)).toBe("unsupported_projection_version");
  await vi.advanceTimersByTimeAsync(32000);
  expect(sockets.length).toBe(9);
  await client.disconnect();
});

it("acknowledges each committed endpoint on its connection version and escalates unanswered requests", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  const sockets: ReturnType<typeof sceneSocket>[] = [];
  const statuses: string[] = [];
  const client = new SceneProjectionClient(
    scope,
    () => {
      sockets.push(sceneSocket());
      return sockets.at(-1)!.socket;
    },
    (status, _scene, projection) => statuses.push(`${status}|${projection?.revision}`),
  );
  const wire = (message: unknown) =>
    scene.encodeObserverSceneMessage(scene.decodeObserverSceneMessage(message));
  await client.connect();
  const first = sockets[0]!;
  first.socket.onopen?.();
  first.deliver(wire(snapshot));
  first.deliver(wire(patch));
  expect(first.messages).toEqual([
    resumeMessage(null),
    ackMessage("9007199254740993", 1),
    ackMessage("9007199254740994", 1),
  ]);
  // A gap waits one reconnect interval for its predecessor, then asks for a backfill on a new
  // connection version, and the repaired endpoint is acknowledged on that version.
  first.deliver(wire(later(2n)));
  await vi.advanceTimersByTimeAsync(999);
  expect(first.messages.length).toBe(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(first.messages.slice(3)).toEqual([resumeMessage("9007199254740994")]);
  first.deliver(wire(later(1n)));
  first.deliver(wire(later(2n)));
  expect(first.messages.slice(4)).toEqual([ackMessage("9007199254740996", 2)]);
  expect(statuses.at(-1)).toBe("ready|9007199254740996");
  // An unanswered request lives 30 s: the backfill escalates to a snapshot request, and that to a
  // reconnect that resumes from no revision and acknowledges the delivered snapshot.
  first.deliver(wire(later(4n)));
  await vi.advanceTimersByTimeAsync(1000);
  expect(first.messages.slice(5)).toEqual([resumeMessage("9007199254740996")]);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(first.messages.length).toBe(6);
  await vi.advanceTimersByTimeAsync(1);
  expect(first.messages.slice(6)).toEqual([resumeMessage(null)]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect([sockets.length, statuses.at(-1)]).toEqual([1, "recovering|9007199254740996"]);
  await vi.advanceTimersByTimeAsync(1000);
  const second = sockets[1]!;
  second.socket.onopen?.();
  second.deliver(wire(snapshotAt(9007199254740998n)));
  expect(second.messages).toEqual([resumeMessage(null), ackMessage("9007199254740998", 1)]);
  expect(statuses.at(-1)).toBe("ready|9007199254740998");
  await client.disconnect();
});
