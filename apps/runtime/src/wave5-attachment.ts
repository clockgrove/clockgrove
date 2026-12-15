import { decodeSceneConnectionAttachment } from "@clockgrove/contracts";
import type { DurableObjectState } from "./cloudflare-adapters.js";
import { SCENE_SOCKET_BOUNDS, type SceneAuthority, type SceneDelivery } from "./scene-delivery.js";

const peerTag = "wave5:peer";
const sceneTag = "wave5:scene";
const read = (socket: WebSocket) => decodeSceneConnectionAttachment(socket.deserializeAttachment());

interface Witness {
  id: string;
  instance: string;
  version: string;
}

// Neither CI process owns the two ends of this connection. Only the short-lived
// relay to the currently authenticated inspector is lost when the owner sleeps.
export class Wave5Probe {
  private readonly relays = new WeakMap<WebSocket, WebSocket>();

  relay(state: DurableObjectState, peer: WebSocket, message: string | ArrayBuffer) {
    if (!state.getTags?.(peer).includes(peerTag)) return false;
    if (typeof message !== "string") return true;
    const controller = this.relays.get(peer);
    if (!controller) return true;
    controller.send(JSON.stringify({ type: "wave5:relay", message }));
    const type = JSON.parse(message).type;
    if (type === "wave5:save" || type === "wave5:verify") {
      this.relays.delete(peer);
      if (type === "wave5:verify") peer.close(1000, "verified");
    }
    return true;
  }

  async control(
    command: string,
    controller: WebSocket,
    state: DurableObjectState,
    instance: string,
    version: string | undefined,
    local: boolean,
    delivery: Pick<SceneDelivery<SceneAuthority>, "resume" | "acknowledge">,
  ): Promise<boolean> {
    if (!state.acceptWebSocket || !state.getWebSockets || !state.getTags || !version) return false;
    const caller = read(controller);
    let [scene] = state.getWebSockets(sceneTag);
    let [peer] = state.getWebSockets(peerTag);
    if (command === "wave5:open") {
      if (caller.acknowledgedRevision !== null || caller.connectionVersion !== 1) return false;
      if (scene && read(scene).principalId !== caller.principalId) return false;
      const sockets = state.getWebSockets().filter((socket) => socket !== peer && socket !== scene);
      if (
        sockets.length + 2 > SCENE_SOCKET_BOUNDS.perSpace ||
        sockets.filter((socket) => read(socket).principalId === caller.principalId).length + 2 >
          SCENE_SOCKET_BOUNDS.perPrincipal
      )
        return false;
      scene?.close(1000, "replaced");
      peer?.close(1000, "replaced");
      const id = crypto.randomUUID();
      const pair = new WebSocketPair();
      scene = pair[1];
      peer = pair[0];
      scene.serializeAttachment(caller);
      peer.serializeAttachment({ id, instance, version } satisfies Witness);
      state.acceptWebSocket(scene, [sceneTag, id]);
      state.acceptWebSocket(peer, [peerTag, id]);
    }
    if (!scene || !peer) return false;
    const witness = peer.deserializeAttachment() as Witness;
    if (!witness || !state.getTags(scene).includes(witness.id)) return false;
    const stored = read(scene);
    if (
      stored.principalId !== caller.principalId ||
      JSON.stringify(stored.audience) !== JSON.stringify(caller.audience)
    )
      return false;
    const revision = stored.acknowledgedRevision;
    if (command.startsWith("wave5:ack:")) {
      if (this.relays.get(peer) !== controller || !/^wave5:ack:\d+$/u.test(command)) return false;
      await delivery.acknowledge(scene, {
        protocolVersion: 1,
        type: "ack",
        connectionVersion: 1,
        revision: BigInt(command.slice("wave5:ack:".length)),
      });
      const acknowledged = read(scene);
      if (acknowledged.acknowledgedRevision === null || !acknowledged.acknowledgedAudienceHash)
        return false;
      scene.send(
        JSON.stringify({ type: "wave5:ack", revision: String(acknowledged.acknowledgedRevision) }),
      );
      return true;
    }
    if (command !== "wave5:open") {
      const finish = command === "wave5:verify";
      if (
        (!finish && command !== "wave5:save") ||
        revision === null ||
        !stored.acknowledgedAudienceHash ||
        stored.connectionVersion !== (local && finish ? 2 : 1) ||
        (!local && (witness.instance === instance || (witness.version !== version) !== finish))
      )
        return false;
      // Renew only the caller's credentials after checking the native cursor. A
      // redeploy can outlast the start command's short-lived issuer token.
      scene.serializeAttachment({ ...stored, authentication: caller.authentication });
      peer.serializeAttachment({ ...witness, instance });
    }
    this.relays.set(peer, controller);
    await delivery.resume(scene, { protocolVersion: 1, type: "resume", lastAppliedRevision: null });
    const current = read(scene);
    if (current.acknowledgedRevision !== revision) return false;
    scene.send(
      JSON.stringify({
        type: command,
        revision: String(revision),
        connectionVersion: current.connectionVersion,
        attachmentId: witness.id,
      }),
    );
    return true;
  }
}
