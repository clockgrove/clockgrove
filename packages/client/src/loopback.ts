import {
  type BrowserScope,
  decodeBrowserScope,
  decodeSceneProjection,
  encodeObserverSceneMessage,
  encodeSceneConnectionControl,
  parseSceneClientControl,
  SCENE_PROTOCOL,
  SCENE_PROTOCOL_VERSION,
  SceneCompatibilityError,
  type SceneProjection,
} from "@clockgrove/contracts/client";
import { type ProjectionSocket, SCENE_RECOVERY } from "./scene-stream.js";

/** Structural port implemented by the in-page host, keeping the client independent of simulation. */
export interface LoopbackSceneSource {
  /** Delivers the current scene synchronously, then committed scenes, until unsubscribe or ended. */
  observe(
    scope: BrowserScope,
    observer: {
      readonly projection: (projection: SceneProjection) => void;
      readonly ended: (reason?: "completed" | "failed") => void;
    },
  ): () => void;
}

/** A single local scene connection; full snapshots also satisfy resume recovery. */
export function loopbackTransport(
  source: LoopbackSceneSource,
  scopeInput: BrowserScope,
): ProjectionSocket {
  const scope = decodeBrowserScope(scopeInput);
  let stopped = false;
  let opened = false;
  let openDelivered = false;
  let openHandler: (() => void) | null = null;
  let unsubscribe: (() => void) | undefined;
  let connectionVersion = 0;
  let messageId = 0;
  let outstanding: { revision: bigint; audienceHash: string } | undefined;
  let acknowledged: typeof outstanding;
  let completed = false;
  let latest: SceneProjection | undefined;
  let pending = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const clearDeadline = () => {
    if (deadline !== undefined) clearTimeout(deadline);
    deadline = undefined;
  };
  let settleClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    settleClosed = resolve;
  });
  const socket: ProjectionSocket = {
    protocol: SCENE_PROTOCOL,
    closed,
    get onopen() {
      return openHandler;
    },
    set onopen(handler) {
      openHandler = handler;
      if (opened && handler !== null) queueMicrotask(deliverOpen);
    },
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      if (stopped || !opened) throw new Error("loopback socket is not open");
      let control;
      try {
        control = parseSceneClientControl(data);
      } catch (error) {
        fail(
          error instanceof SceneCompatibilityError ? "unsupported_protocol" : "malformed_control",
        );
        return;
      }
      if (control.type === "ack") {
        if (
          control.connectionVersion !== connectionVersion ||
          control.revision !== outstanding?.revision
        ) {
          fail("malformed_control");
          return;
        }
        clearDeadline();
        acknowledged = outstanding;
        outstanding = undefined;
        try {
          flush();
        } catch {
          fail("internal_error");
        }
        return;
      }
      if (control.type !== "resume") {
        fail("malformed_control");
        return;
      }
      if (connectionVersion === Number.MAX_SAFE_INTEGER) {
        fail("internal_error");
        return;
      }
      connectionVersion++;
      clearDeadline();
      outstanding = undefined;
      acknowledged = undefined;
      try {
        if (unsubscribe === undefined && !completed) {
          const release = source.observe(scope, {
            projection: receive,
            ended(reason) {
              if (reason !== "completed") {
                fail("internal_error");
                return;
              }
              completed = true;
              clearDeadline();
              const release = unsubscribe;
              unsubscribe = undefined;
              release?.();
            },
          });
          if (stopped || completed) release();
          else unsubscribe = release;
        } else {
          pending = latest !== undefined;
          flush();
        }
      } catch {
        fail("internal_error");
      }
    },
    close() {
      if (stopped) return;
      stopped = true;
      clearDeadline();
      const release = unsubscribe;
      unsubscribe = undefined;
      latest = undefined;
      pending = false;
      try {
        release?.();
      } finally {
        settleClosed();
        socket.onclose?.();
      }
    },
  };
  function fail(reason: "internal_error" | "malformed_control" | "unsupported_protocol") {
    if (stopped) return;
    try {
      socket.onmessage?.({
        data: encodeSceneConnectionControl({
          protocolVersion: SCENE_PROTOCOL_VERSION,
          type: "disconnect",
          reason,
        }),
      });
      socket.onerror?.();
    } finally {
      socket.close();
    }
  }
  function receive(value: SceneProjection) {
    if (stopped || completed) return;
    try {
      const projection = decodeSceneProjection(value);
      if (
        (["tenantId", "worldId", "timelineId", "spaceId"] as const).some(
          (key) => projection[key] !== scope[key],
        )
      )
        throw new Error("scene scope mismatch");
      latest = projection;
      pending = true;
      flush();
    } catch {
      fail("internal_error");
    }
  }
  function flush() {
    if (stopped || !pending || outstanding !== undefined || latest === undefined) return;
    if (
      acknowledged?.audienceHash === latest.audienceHash &&
      acknowledged.revision >= latest.revision
    ) {
      pending = false;
      return;
    }
    if (messageId === Number.MAX_SAFE_INTEGER) throw new Error("message identity exhausted");
    const projection = latest;
    const data = encodeObserverSceneMessage({
      ...scope,
      protocolVersion: SCENE_PROTOCOL_VERSION,
      messageId: `loopback:${connectionVersion}:${++messageId}`,
      lane: "projection",
      type: "snapshot",
      projectionRevision: projection.revision,
      // Simulation has no wall clock; transport time is deliberately a fixed valid instant.
      sentAt: "1970-01-01T00:00:00.000Z",
      payload: projection,
    });
    pending = false;
    outstanding = { revision: projection.revision, audienceHash: projection.audienceHash };
    if (!completed)
      deadline = setTimeout(() => {
        if (stopped) return;
        try {
          socket.onmessage?.({
            data: encodeSceneConnectionControl({
              protocolVersion: SCENE_PROTOCOL_VERSION,
              type: "recovery",
              reason: "backpressure",
            }),
          });
        } finally {
          socket.close();
        }
      }, SCENE_RECOVERY.requestTimeoutMs);
    socket.onmessage?.({ data });
  }
  function deliverOpen() {
    if (stopped || openDelivered || openHandler === null) return;
    openDelivered = true;
    try {
      openHandler();
    } catch {
      fail("internal_error");
    }
  }
  queueMicrotask(() => {
    if (stopped) return;
    opened = true;
    deliverOpen();
  });
  return socket;
}
