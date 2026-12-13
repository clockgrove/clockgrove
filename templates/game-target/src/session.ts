import { loopbackTransport, type SceneProjection, SceneProjectionClient } from "@clockgrove/client";
import { movementCompletionTime } from "@clockgrove/domain";
import { createInMemoryWorldHost, SCENARIO_LIMITS, seedGenesis } from "@clockgrove/simulator";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import type { ScenarioRun } from "../../../packages/simulator/src/scenario/bundle.js";
import {
  evaluateAssertion,
  evaluateEquivalence,
} from "../../../packages/simulator/src/scenario/compare.js";
import { decodeScenario } from "../../../packages/simulator/src/scenario/document.js";
import type { Cue, Feedback, GameTarget, TargetPack } from "./target.js";

const sha256 = async (bytes: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

export async function createSession(pack: TargetPack, target?: GameTarget) {
  const seeded = await seedGenesis({ artifact: pack.artifact, source: pack.source }, { sha256 });
  if (!seeded.ok) throw new Error(seeded.error.message);
  const host = await createInMemoryWorldHost(
    {
      artifact: pack.artifact,
      source: pack.source,
      genesis: seeded.value.bundle,
      scenario: pack.scenario,
    },
    { sha256 },
  );
  const initial = await host.snapshot();
  const player = initial.state.entities.find(
    (entity) => entity.objectId === pack.layout.actors[0]?.id,
  );
  if (!player) throw new Error("Layout must identify the player as its first actor");
  const scope = {
    tenantId: initial.state.tenantId,
    worldId: initial.state.worldId,
    timelineId: initial.state.timelineId,
    spaceId: player.spaceId,
  };
  let scene: SceneProjection | undefined;
  let paused = false;
  let busy = false;
  const commands: unknown[] = [];
  const client = new SceneProjectionClient(
    scope,
    () => loopbackTransport(host, scope),
    (status, _scene, value) => {
      if (status === "ready" && value) {
        scene = value;
        target?.renderState(value);
      }
    },
  );
  await target?.loadPack(pack);
  await client.connect();
  const current = () => {
    if (!scene) throw new Error("Scene is not ready");
    return scene;
  };
  const step = async (input: unknown) => {
    if (paused || busy) throw new Error("Session paused or busy");
    if (commands.length >= SCENARIO_LIMITS.steps) throw new Error("Session step limit reached");
    busy = true;
    try {
      await host.step(input);
      commands.push(structuredClone(input));
      const snapshot = await host.snapshot();
      const cues: Cue[] = snapshot.events.flatMap((event) => {
        const cue = typeof event.type === "string" ? pack.cues[event.type] : undefined;
        return cue ? [cue] : [];
      });
      target?.applyCues(cues);
    } finally {
      busy = false;
    }
  };
  const feedback = async (note: string) => {
    if (!paused || busy) throw new Error("Pause before taking feedback");
    if (!note.trim() || note.length > 4096) throw new Error("Note must contain 1–4096 characters");
    busy = true;
    try {
      const state = current();
      const position = state.entities.find((entity) => entity.objectId === player.objectId)!.pose
        .coordinates;
      const candidates = [
        ...pack.layout.places,
        ...pack.layout.actors.filter((actor) => actor.id !== player.objectId),
      ]
        .map((entry) => {
          const at =
            state.entities.find((entity) => entity.objectId === entry.id)?.pose.coordinates ??
            entry.at.map(String);
          const distance = at.reduce(
            (sum, value, i) => sum + (BigInt(value) - BigInt(position[i] ?? "0")) ** 2n,
            0n,
          );
          return { entry, distance };
        })
        .sort((a, b) =>
          a.distance < b.distance
            ? -1
            : a.distance > b.distance
              ? 1
              : a.entry.id.localeCompare(b.entry.id),
        );
      const nearest = candidates[0]?.entry;
      const record: Omit<Feedback, "screenshot"> = {
        format: "world-feedback/1",
        pack: state.pack!,
        playerId: player.objectId,
        note,
        position: [...position],
        tick: String(state.simulationTime),
        nearest: nearest ? { id: nearest.id, label: nearest.sourceId } : null,
        commands: structuredClone(commands),
      };
      if (!target) throw new Error("Feedback requires a capture adapter");
      return await target.captureFeedback(record);
    } finally {
      busy = false;
    }
  };
  return {
    step,
    current,
    feedback,
    commands,
    pause() {
      if (busy) throw new Error("Session busy");
      paused = true;
    },
    resume() {
      if (busy) throw new Error("Session busy");
      paused = false;
    },
    get paused() {
      return paused;
    },
    async move(coordinates: bigint[]) {
      if (commands.length > SCENARIO_LIMITS.steps - 2)
        throw new Error("Session step limit reached");
      const before = current();
      const entity = before.entities.find((value) => value.objectId === player.objectId)!;
      await step({
        kind: "command",
        key: `input-${commands.length}`,
        type: "movement.start",
        version: 1,
        payload: {
          objectId: player.objectId,
          destination: {
            kind: "pose",
            pose: {
              frameId: entity.pose.frameId,
              frameVersion: entity.pose.frameVersion,
              coordinates,
            },
          },
          unitsPerSecond: 1000n,
        },
      });
      const snapshot = await host.snapshot();
      const moved = snapshot.state.entities.find((value) => value.objectId === player.objectId)!;
      const destination =
        moved.movement?.status === "active"
          ? movementCompletionTime(moved.movement.segment)
          : snapshot.state.simulationTime;
      await step({
        kind: "advance",
        key: `input-arrive-${commands.length}`,
        mode: "fast-forward",
        to: destination,
      });
    },
    async finish(): Promise<ScenarioRun> {
      const run = await host.finish();
      const scenario = decodeScenario(pack.scenario);
      const runs = new Map([[run.name, run]]);
      const equivalences = new Map(
        scenario.equivalences.map((entry) => {
          const result = evaluateEquivalence(entry, runs);
          return [result.id, result] as const;
        }),
      );
      const assertions = scenario.assertions.map((entry) =>
        evaluateAssertion(entry, runs, equivalences),
      );
      if (assertions.some((entry) => !entry.passed))
        throw new Error(`Quest assertion failed: ${JSON.stringify(assertions)}`);
      for (const command of run.commands) {
        const outcome = command.outcome as { code?: string };
        if (outcome.code) throw new Error(`Quest command refused: ${outcome.code}`);
      }
      return run;
    },
    close() {
      client.disconnect();
    },
  };
}

/** JSON uses the SDK resource codec, including its existing bigint representation. */
export const feedbackBytes = (record: Feedback) => encodeResource(record);
export const readFeedback = (bytes: Uint8Array) => decodeResource(bytes, "feedback") as Feedback;
export async function replayFeedback(pack: TargetPack, record: Feedback) {
  if (record.format !== "world-feedback/1" || record.commands.length > SCENARIO_LIMITS.steps)
    throw new Error("Invalid feedback record");
  const session = await createSession(pack);
  try {
    if (
      session.current().pack?.id !== record.pack.id ||
      session.current().pack?.version !== record.pack.version
    )
      throw new Error("Feedback pack mismatch");
    for (const command of record.commands) await session.step(command);
    const scene = session.current();
    const position = scene.entities.find((entity) => entity.objectId === record.playerId)?.pose
      .coordinates;
    if (
      String(scene.simulationTime) !== record.tick ||
      JSON.stringify(position) !== JSON.stringify(record.position)
    )
      throw new Error("Feedback replay diverged");
    return { tick: String(scene.simulationTime), position };
  } finally {
    session.close();
  }
}
