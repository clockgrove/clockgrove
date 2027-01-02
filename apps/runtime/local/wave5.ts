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
  waitForRedeploy?: (signal: AbortSignal) => Promise<void>;
  start?: { revision: string; attachmentId: string };
}

interface Hibernation {
  version: string;
  evict?: () => Promise<void>;
}

export async function probeHibernation(
  access: Pick<Probe, "origin" | "scope" | "token">,
  observation: Hibernation,
) {
  // Same transport deadline as staging-runtime.mjs, including the idle window.
  const { revision } = await recover(
    { ...access, phase: "start", hosted: !observation.evict },
    AbortSignal.timeout(30_000),
    observation,
  );
  return revision;
}

async function recover(probe: Probe, signal: AbortSignal, observation?: Hibernation) {
  const scope = decodeBrowserScope(probe.scope);
  const socket = await sceneSocket(scope, async () => probe.token, probe.origin, { signal });
  const monitor = new AbortController();
  let idle: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<{ revision: string; attachmentId: string }>((resolve, reject) => {
      let state: "initial" | "idle" | "redeploy" | "wave5:open" | "wave5:save" | "wave5:verify" =
        "initial";
      let revision: bigint | null = null;
      let projected = false;
      let attachmentId: string | undefined;
      let instance: string | undefined;
      let worker: string | undefined;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      socket.onclose = socket.onerror = () => reject(new Error("scene socket lost"));
      socket.onopen = () => {
        if (socket.protocol !== SCENE_PROTOCOL) return reject(new Error("scene protocol mismatch"));
        socket.send(
          encodeSceneConnectionControl({
            protocolVersion: 1,
            type: "resume",
            lastAppliedRevision: null,
          }),
        );
      };
      socket.onmessage = async ({ data }) => {
        try {
          if (state === "idle") throw new Error("scene did not stay idle");
          const value = JSON.parse(data);
          if (value.type === "recovery" || value.type === "disconnect") {
            const control = decodeSceneServerControl(value);
            if (control.type === "recovery" && control.reason === "snapshot_required") return;
            throw new Error("unexpected scene recovery");
          }
          if (state !== "initial" && state !== "redeploy" && value.type === state) {
            const version =
              observation || probe.hosted || state === "wave5:open"
                ? 1
                : state === "wave5:save"
                  ? 2
                  : 3;
            if (
              !projected ||
              revision === null ||
              value.revision !== String(revision) ||
              value.connectionVersion !== version ||
              typeof value.instance !== "string" ||
              !value.instance ||
              typeof value.worker !== "string" ||
              !value.worker ||
              (observation && value.worker !== observation.version)
            )
              throw new Error(
                "scene attachment did not resume at the expected version and revision",
              );
            projected = false;
            if (state === "wave5:open") {
              if (
                typeof value.attachmentId !== "string" ||
                !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(value.attachmentId)
              )
                throw new Error("missing scene attachment identity");
              attachmentId = value.attachmentId;
              instance = value.instance;
              worker = value.worker;
              state = "idle";
              if (observation?.evict) {
                await observation.evict();
                signal.throwIfAborted();
                state = "wave5:save";
                socket.send(state);
                return;
              }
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
            if (
              !attachmentId ||
              value.attachmentId !== attachmentId ||
              ((probe.hosted || observation) &&
                (value.instance === instance ||
                  (value.worker !== worker) !== (state === "wave5:verify")))
            )
              throw new Error("expected the original socket on a restarted owner");
            if (observation) return resolve({ revision: String(revision), attachmentId });
            if (state === "wave5:save") {
              instance = value.instance;
              state = "redeploy";
              if (probe.hosted) {
                if (!probe.waitForRedeploy) throw new Error("missing redeploy monitor");
                await probe.waitForRedeploy(AbortSignal.any([signal, monitor.signal]));
                monitor.signal.throwIfAborted();
              }
              state = "wave5:verify";
              socket.send(state);
              return;
            }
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
            (state !== "redeploy" && revision !== null && frame.projectionRevision < revision) ||
            (state !== "redeploy" &&
              frame.type === "patch" &&
              frame.payload.fromRevision !== revision)
          )
            throw new Error("scene did not resume in scope from the acknowledged revision");
          // Deploy checks may fan out scoped frames. They never prove the requested resume.
          if (state === "redeploy") return;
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
            state = "wave5:open";
            socket.send(state);
          }
          projected = true;
        } catch (error) {
          reject(error);
        }
      };
    });
  } finally {
    monitor.abort();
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
  // Leave ten minutes of the hosted runner's 110-minute limit for setup and recording.
  const minutes = probe.hosted && probe.phase === "start" ? 100 : 5;
  const signal = AbortSignal.timeout(minutes * 60_000);
  const proof = probe.phase === "start" ? await recover(probe, signal) : probe.start;
  if (!proof) throw new Error("missing start attachment");
  if (probe.phase === "finish") await conversation(probe, signal);
  return {
    revision: proof.revision,
    attachmentId: proof.attachmentId,
    hibernation: probe.hosted ? "passed" : "hosted only",
    ...(probe.phase === "finish" ? { conversation: "passed" } : {}),
  };
}
