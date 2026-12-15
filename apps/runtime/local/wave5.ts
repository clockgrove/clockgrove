import {
  decodeBrowserScope,
  decodeObserverSceneMessage,
  decodeOpaqueId,
  decodeSceneServerControl,
  encodeSceneConnectionControl,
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
      let state: "initial" | "idle" | "wave5:restore" | "wave5:save" | "wave5:verify" =
        probe.phase === "start" ? "initial" : "wave5:restore";
      let revision = probe.start ? BigInt(probe.start.revision) : null;
      let projected = false;
      const waitForEviction = () => {
        state = "idle";
        projected = false;
        // Allow 20 quiet seconds for staging to evict the SpaceDO. Only its reply proves it.
        idle = setTimeout(
          () => {
            state = probe.phase === "start" ? "wave5:save" : "wave5:verify";
            socket.send(state);
          },
          probe.hosted ? 20_000 : 0,
        );
      };
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      socket.onclose = socket.onerror = () => reject(new Error("scene socket lost"));
      socket.onopen = () => {
        if (socket.protocol !== SCENE_PROTOCOL) return reject(new Error("scene protocol mismatch"));
        socket.send(
          probe.phase === "finish"
            ? "wave5:restore"
            : encodeSceneConnectionControl({
                protocolVersion: 1,
                type: "resume",
                lastAppliedRevision: null,
              }),
        );
      };
      socket.onmessage = ({ data }) => {
        try {
          if (state === "idle") throw new Error("scene did not stay idle");
          const value = JSON.parse(data);
          if (value.type === "recovery" || value.type === "disconnect") {
            const control = decodeSceneServerControl(value);
            if (control.type === "recovery" && control.reason === "snapshot_required") return;
            throw new Error("unexpected scene recovery");
          }
          // Fanout can supply a projection but never the post-resume version confirmation.
          if (state !== "initial" && value.type === state) {
            const version = state === "wave5:restore" || probe.hosted ? 1 : 2;
            if (
              !projected ||
              revision === null ||
              value.revision !== String(revision) ||
              value.connectionVersion !== version
            )
              throw new Error(
                "scene attachment did not resume at the expected version and revision",
              );
            if (state === "wave5:restore") {
              if (
                value.attachmentId !== probe.start?.attachmentId ||
                (probe.hosted && value.restarted !== true)
              )
                throw new Error("expected the saved attachment on a restarted owner");
              waitForEviction();
              return;
            }
            const attachmentId =
              state === "wave5:save" ? value.attachmentId : probe.start?.attachmentId;
            if (
              typeof attachmentId !== "string" ||
              !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(attachmentId)
            )
              throw new Error("missing scene attachment identity");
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
          if (state === "initial") {
            revision = frame.projectionRevision;
            socket.send(
              encodeSceneConnectionControl({
                protocolVersion: 1,
                type: "ack",
                revision,
                connectionVersion: 1,
              }),
            );
            waitForEviction();
          } else {
            projected = true;
          }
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
