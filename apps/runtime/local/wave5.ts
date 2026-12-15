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
  priorRevision?: string;
}

async function recover(probe: Probe, signal: AbortSignal) {
  const scope = decodeBrowserScope(probe.scope);
  const prior = probe.priorRevision === undefined ? null : BigInt(probe.priorRevision);
  if (probe.hosted && probe.phase === "finish" && prior === null)
    throw new Error("missing start cursor");
  const socket = await sceneSocket(scope, async () => probe.token, probe.origin, { signal });
  let idle: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      let state: "initial" | "idle" | "duplicate" | "restored" | "warm" | "barrier" = "initial";
      let revision = prior;
      const resume = (lastAppliedRevision: bigint | null) =>
        socket.send(
          encodeSceneConnectionControl({ protocolVersion: 1, type: "resume", lastAppliedRevision }),
        );
      const acknowledge = (revision: bigint) =>
        socket.send(
          encodeSceneConnectionControl({
            protocolVersion: 1,
            type: "ack",
            revision,
            connectionVersion: 1,
          }),
        );
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      socket.onclose = socket.onerror = () => reject(new Error("scene socket lost"));
      socket.onopen = () => {
        if (socket.protocol !== SCENE_PROTOCOL) return reject(new Error("scene protocol mismatch"));
        resume(prior);
      };
      socket.onmessage = ({ data }) => {
        try {
          if (state === "idle") throw new Error("scene did not stay idle");
          const value = JSON.parse(data);
          if (value.type === "recovery" || value.type === "disconnect") {
            const control = decodeSceneServerControl(value);
            if (state === "duplicate") {
              if (control.type !== "recovery" || control.reason !== "revision_unavailable")
                throw new Error("expected rejection of the stored acknowledgement");
              state = "restored";
              resume(null);
              return;
            }
            if (
              state === "warm" &&
              control.type === "recovery" &&
              control.reason === "revision_unavailable"
            ) {
              state = "barrier";
              return;
            }
            if (control.type === "recovery" && control.reason === "snapshot_required") return;
            throw new Error("unexpected scene recovery");
          }
          if (state === "duplicate") throw new Error("missing stored acknowledgement");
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
          if (state === "warm") throw new Error("expected the warm scene to reject version one");
          if (state === "barrier") return resolve(String(revision));
          revision = frame.projectionRevision;
          if (state === "initial") {
            const cursor = revision;
            acknowledge(cursor);
            state = "idle";
            // Allow 20 quiet seconds for staging to evict the SpaceDO. Elapsed time alone proves nothing.
            idle = setTimeout(
              () => {
                // Without a stored cursor, SceneDelivery accepts this as a new ack
                // after eviction. Only a duplicate must get revision_unavailable.
                state = "duplicate";
                acknowledge(cursor);
              },
              probe.hosted ? 20_000 : 0,
            );
          } else {
            // SceneDelivery.resume increments a resident intent's version. Only a lost
            // intent keeps v1. The next projection fences any revision_unavailable reply.
            acknowledge(revision);
            state = probe.hosted ? "barrier" : "warm";
            resume(null);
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
  const revision = await recover(probe, signal);
  if (probe.phase === "finish") await conversation(probe, signal);
  return {
    revision,
    hibernation: probe.hosted ? "passed" : "hosted only",
    ...(probe.phase === "finish" ? { conversation: "passed" } : {}),
  };
}
