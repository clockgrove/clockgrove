import * as contracts from "@clockgrove/contracts";
import { vi } from "vitest";
import { sceneSocket } from "../../../packages/client/test/socket-fixture.js";
import { SceneSession } from "../src/scene-api.js";

export function sceneSession(onClear = () => {}) {
  const sockets: ReturnType<typeof sceneSocket>[] = [];
  const session = new SceneSession("http://local.test", onClear, () => {
    const fixture = sceneSocket();
    sockets.push(fixture);
    return fixture.socket;
  });
  return {
    session,
    sockets,
    async deliver(
      scene: contracts.LivingScene,
      bindings: contracts.SceneProjection["presentationBindings"] = [],
    ) {
      await vi.advanceTimersByTimeAsync(0);
      const current = sockets.at(-1);
      if (!current) throw new Error("scene socket not opened");
      current.socket.onopen?.();
      current.receive(scene, bindings);
      await vi.advanceTimersByTimeAsync(0);
      return current;
    },
  };
}

export function selectionOf(value?: contracts.EntitySelection) {
  return { objectId: value?.objectId, status: value ? "ready" : "none", value };
}
