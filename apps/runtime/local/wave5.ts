import {
  decodeBrowserScope,
  decodeObserverSceneMessage,
  decodeOpaqueId,
  decodeSceneServerControl,
  SCENE_PROTOCOL,
} from "@clockgrove/contracts";
import { sceneSocket, WorldClient } from "../../../packages/client/src/index.js";
import type { LocalWorldReady } from "./world.js";

interface Probe {
  origin: string;
  scope: LocalWorldReady["scope"];
  token: string;
  phase: "start" | "finish";
  hosted: boolean;
  start?: { revision: string; attachmentId: string };
}

async function recover(probe: Probe, signal: AbortSignal) {
  const scope = decodeBrowserScope(probe.scope);
  if (probe.phase === "finish" && !probe.start) throw new Error("missing start attachment");
  const socket = await sceneSocket(scope, async () => probe.token, probe.origin, { signal });
  let idle: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<{ revision: string; attachmentId: string }>((resolve, reject) => {
      let state: "wave5:open" | "wave5:ack" | "idle" | "wave5:save" | "wave5:verify" =
        probe.phase === "start" ? "wave5:open" : "wave5:verify";
      let revision = probe.start ? BigInt(probe.start.revision) : null;
      let attachmentId = probe.start?.attachmentId;
      let projected = false;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      socket.onclose = socket.onerror = () => reject(new Error("scene socket lost"));
      socket.onopen = () => {
        if (socket.protocol !== SCENE_PROTOCOL) return reject(new Error("scene protocol mismatch"));
        socket.send(state);
      };
      socket.onmessage = ({ data }) => {
        try {
          if (state === "idle") throw new Error("scene did not stay idle");
          const relay = JSON.parse(data);
          if (relay.type !== "wave5:relay") throw new Error("expected a native probe response");
          const value = JSON.parse(relay.message);
          if (value.type === "recovery" || value.type === "disconnect") {
            const control = decodeSceneServerControl(value);
            if (control.type === "recovery" && control.reason === "snapshot_required") return;
            throw new Error("unexpected scene recovery");
          }
          if (value.type === state) {
            if (!projected || revision === null) throw new Error("missing projection");
            if (state === "wave5:ack") {
              if (value.revision !== String(revision)) throw new Error("incorrect native cursor");
              state = "idle";
              projected = false;
              // Allow 20 quiet seconds for staging eviction. The incarnation check proves it.
              idle = setTimeout(
                () => {
                  state = "wave5:save";
                  socket.send(state);
                },
                probe.hosted ? 20_000 : 0,
              );
              return;
            }
            const version =
              probe.hosted || state === "wave5:open" ? 1 : state === "wave5:save" ? 2 : 3;
            if (value.connectionVersion !== version) throw new Error("incorrect native version");
            if (state === "wave5:open") {
              attachmentId = value.attachmentId;
              state = "wave5:ack";
              socket.send(`wave5:ack:${revision}`);
              return;
            }
            if (
              typeof attachmentId !== "string" ||
              !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(attachmentId) ||
              value.attachmentId !== attachmentId ||
              value.revision !== String(revision)
            )
              throw new Error("native attachment does not match checkpoint");
            return resolve({ revision: String(revision), attachmentId });
          }
          const frame = decodeObserverSceneMessage(value);
          if (frame.type !== "snapshot" && frame.type !== "patch")
            throw new Error("expected projection");
          if (
            frame.tenantId !== scope.tenantId ||
            frame.worldId !== scope.worldId ||
            frame.timelineId !== scope.timelineId ||
            frame.spaceId !== scope.spaceId ||
            frame.projectionRevision === undefined ||
            frame.projectionRevision !==
              (frame.type === "snapshot" ? frame.payload.revision : frame.payload.toRevision) ||
            (revision !== null && frame.projectionRevision < revision) ||
            (frame.type === "patch" && frame.payload.fromRevision !== revision)
          )
            throw new Error("scene did not resume in scope from the acknowledged revision");
          if (state === "wave5:open") revision = frame.projectionRevision;
          projected = true;
        } catch (error) {
          reject(error);
        }
      };
    });
  } finally {
    clearTimeout(idle);
    socket.close();
  }
}

async function conversation(probe: Probe, signal: AbortSignal) {
  const client = new WorldClient(probe.origin, {
    fetch: (url, init) => fetch(url, { ...init, signal }),
  });
  const access = { credential: async () => probe.token, scope: decodeBrowserScope(probe.scope) };
  const actor = decodeOpaqueId("beacon.master", "ObjectId");
  const session = await client.createConversation(access, actor);
  if ("refused" in session) throw new Error("conversation admission refused");
  let cleaned = false;
  try {
    const title = `Wave 5 ${crypto.randomUUID()}`;
    const changed = await client.titleConversation(access, session.sessionId, title);
    if ("refused" in changed) throw new Error("conversation title refused");
    const transcript = await client.readConversation(access, session.sessionId);
    if (
      "refused" in transcript ||
      transcript.session.title !== title ||
      transcript.session.sessionId !== session.sessionId ||
      transcript.session.actorId !== actor ||
      transcript.session.privacyClass !== "conversation"
    )
      throw new Error("private conversation did not round trip");
  } finally {
    cleaned = (await client.deleteConversation(access, session.sessionId)) === true;
  }
  if (!cleaned) throw new Error("conversation cleanup failed");
}

export async function probeWave5(probe: Probe) {
  // Bound the entire network probe, including the idle window and SDK ticket retries.
  const signal = AbortSignal.timeout(5 * 60_000);
  const { revision, attachmentId } = await recover(probe, signal);
  if (probe.phase === "finish") await conversation(probe, signal);
  return {
    revision,
    attachmentId,
    hibernation: probe.hosted ? "passed" : "hosted only",
    ...(probe.phase === "finish" ? { conversation: "passed" } : {}),
  };
}
