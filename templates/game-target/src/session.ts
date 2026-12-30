import { loopbackTransport, type SceneProjection, SceneProjectionClient } from "@clockgrove/client";
import { movementCompletionTime } from "@clockgrove/domain";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { seedGenesis } from "../../../packages/simulator/src/genesis.js";
import { createInMemoryWorldHost } from "../../../packages/simulator/src/host.js";
import type { ScenarioRun } from "../../../packages/simulator/src/scenario/bundle.js";
import {
  evaluateAssertion,
  evaluateEquivalence,
} from "../../../packages/simulator/src/scenario/compare.js";
import {
  decodeScenario,
  SCENARIO_LIMITS,
} from "../../../packages/simulator/src/scenario/document.js";
import type { Cue, Feedback, GameTarget, TargetPack } from "./target.js";

const sha256 = async (bytes: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const saveKey = "clockgrove.local-session";

export async function clearSavedSession(
  storage: Pick<Storage, "getItem" | "removeItem">,
  saved: string | null | undefined,
) {
  const clear = () => {
    if (storage.getItem(saveKey) !== saved)
      throw new Error("Saved session changed in another session; reload before continuing");
    storage.removeItem(saveKey);
  };
  if (typeof window !== "undefined") {
    if (!navigator.locks)
      throw new Error("Persistent sessions require browser locks in a secure context");
    await navigator.locks.request(saveKey, clear);
  } else clear();
}

export async function createSession(
  pack: TargetPack,
  target?: GameTarget,
  storage?: Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem">>,
) {
  const identity = await sha256(encodeResource(pack.artifact));
  let saved = storage?.getItem(saveKey);
  let reset = false;
  if (storage && typeof window !== "undefined" && !navigator.locks)
    throw new Error("Persistent sessions require browser locks in a secure context");
  const history =
    saved !== undefined && saved !== null
      ? (decodeResource(new TextEncoder().encode(saved), "session") as {
          artifact: string;
          commands: unknown[];
        })
      : undefined;
  if (
    saved !== undefined &&
    saved !== null &&
    (!history ||
      typeof history !== "object" ||
      history.artifact !== identity ||
      !Array.isArray(history.commands) ||
      history.commands.length > SCENARIO_LIMITS.steps)
  )
    throw new Error("Saved session is invalid or belongs to another artifact; start a new world");
  const seeded = await seedGenesis({ artifact: pack.artifact, source: pack.source }, { sha256 });
  if (!seeded.ok) throw new Error(seeded.error.message);
  const hostFor = (run?: string) =>
    createInMemoryWorldHost(
      {
        artifact: pack.artifact,
        source: pack.source,
        genesis: seeded.value.bundle,
        scenario: pack.scenario,
        ...(run === undefined ? {} : { run }),
      },
      { sha256 },
    );
  let host = await hostFor();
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
  let stepping = false;
  let pendingScene: SceneProjection | undefined;
  let facing: -1 | 1 = 1;
  let interaction: { id: string; text: string } | null = null;
  const sideOn = pack.layout.view.camera === "side-on";
  const commands: unknown[] = [];
  let encounterState = initial.state.confrontations ?? [];
  for (const input of history?.commands ?? []) {
    await host.step(input);
    commands.push(structuredClone(input));
  }
  encounterState = (await host.snapshot()).state.confrontations ?? [];
  const client = new SceneProjectionClient(
    scope,
    () => loopbackTransport(host, scope),
    (status, _scene, value) => {
      if (status === "ready" && value) {
        if (stepping) pendingScene = value;
        else {
          scene = value;
          target?.renderState(value);
        }
      }
    },
  );
  await target?.loadPack(pack);
  await client.connect();
  const current = () => {
    if (!scene) throw new Error("Scene is not ready");
    return scene;
  };
  /** Runs one host step and returns the cues of its events; the caller applies them. */
  const runStep = async (input: unknown): Promise<Cue[]> => {
    if (paused || busy) throw new Error("Session paused or busy");
    if (reset) throw new Error("Session reset; reload before continuing");
    if (commands.length >= SCENARIO_LIMITS.steps) throw new Error("Session step limit reached");
    busy = true;
    stepping = true;
    let restoreUnsavedStep = false;
    try {
      if (storage && storage.getItem(saveKey) !== saved)
        throw new Error("Saved session changed in another session; reload before continuing");
      await host.step(input);
      // The snapshot holds only this step's events.
      const snapshot = await host.snapshot();
      restoreUnsavedStep = true;
      const nextCommands = [...commands, structuredClone(input)];
      if (storage) {
        const next = new TextDecoder().decode(
          encodeResource({ artifact: identity, commands: nextCommands }),
        );
        const persist = () => {
          if (storage.getItem(saveKey) !== saved)
            throw new Error("Saved session changed in another session; reload before continuing");
          storage.setItem(saveKey, next);
          saved = next;
        };
        // Web Locks serialize compare-and-replace across tabs; injected Node storage runs in one task.
        if (typeof window !== "undefined") await navigator.locks.request(saveKey, persist);
        else persist();
      }
      restoreUnsavedStep = false;
      commands.push(nextCommands.at(-1));
      encounterState = snapshot.state.confrontations ?? [];
      if (pendingScene) {
        scene = pendingScene;
        target?.renderState(scene);
      }
      return snapshot.events.flatMap((event) => {
        const cue = typeof event.type === "string" ? pack.cues[event.type] : undefined;
        return cue ? [cue] : [];
      });
    } catch (error) {
      // Only persistence failure may roll back a successful step; host failures retain terminal state.
      if (restoreUnsavedStep) {
        await client.disconnect();
        host = await hostFor();
        for (const command of commands) await host.step(command);
        await client.connect();
      }
      throw error;
    } finally {
      pendingScene = undefined;
      stepping = false;
      busy = false;
    }
  };
  const step = async (input: unknown) => {
    const cues = await runStep(input);
    target?.applyCues(cues);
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
  // Saving a step yields to the event loop; keep each complete input together across those yields.
  // Internal callers use the unwrapped step/runStep so they do not wait on themselves.
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive =
    <A extends unknown[], R>(operation: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      if (paused) return Promise.reject(new Error("Session paused or busy"));
      const run = queue.then(() => operation(...args));
      queue = run.catch(() => undefined);
      return run;
    };
  const move = async (coordinates: bigint[]) => {
    if (commands.length > SCENARIO_LIMITS.steps - 2) throw new Error("Session step limit reached");
    if (sideOn && (coordinates.length !== 2 || coordinates[1] !== 0n))
      throw new Error("Side-on movement stays on the ground line y=0");
    if (sideOn && (coordinates[0]! < 0n || coordinates[0]! >= BigInt(pack.layout.view.size[0]!)))
      throw new Error("Side-on movement stays within the authored horizontal extent");
    const before = current();
    const entity = before.entities.find((value) => value.objectId === player.objectId)!;
    // Arrival can surface in either step; both steps' cues are applied together at the end.
    const started = await runStep({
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
    if (sideOn) {
      const delta = coordinates[0]! - BigInt(entity.pose.coordinates[0]!);
      if (delta !== 0n) facing = delta < 0n ? -1 : 1;
      target?.face?.(facing);
    }
    let arrived: Cue[] = [];
    try {
      const snapshot = await host.snapshot();
      const moved = snapshot.state.entities.find((value) => value.objectId === player.objectId)!;
      const destination =
        moved.movement?.status === "active"
          ? movementCompletionTime(moved.movement.segment)
          : snapshot.state.simulationTime;
      arrived = await runStep({
        kind: "advance",
        key: `input-arrive-${commands.length}`,
        mode: "fast-forward",
        to: destination,
      });
    } finally {
      // Applied once, so an audio adapter plays each arrival sound once.
      target?.applyCues([...started, ...arrived]);
    }
  };
  const available = (id: string, residentId: string) => {
    if (
      (pack.confrontations ?? []).some(
        (entry) =>
          entry.id !== id &&
          entry.residentId === residentId &&
          encounterState.some(
            (progress) =>
              progress.id === entry.id &&
              (progress.phase === "tell" || progress.phase === "opening"),
          ),
      )
    )
      throw new Error("Resident is engaged in another confrontation");
  };
  return {
    step: exclusive(step),
    reset: exclusive(async () => {
      if (!storage?.removeItem) throw new Error("Reset requires persistent storage");
      await clearSavedSession(
        { getItem: (key) => storage.getItem(key), removeItem: (key) => storage.removeItem!(key) },
        saved,
      );
      saved = null;
      reset = true;
    }),
    current,
    feedback,
    commands,
    get confrontations() {
      return (pack.confrontations ?? []).map((declaration) => ({
        ...declaration,
        phase: encounterState.find((entry) => entry.id === declaration.id)?.phase ?? "ready",
      }));
    },
    approach: exclusive(async (id: string) => {
      const declaration = pack.confrontations?.find((entry) => entry.id === id);
      if (!declaration) throw new Error("Unknown confrontation");
      available(id, declaration.residentId);
      for (const actor of [declaration.playerId, declaration.residentId]) {
        const snapshot = await host.snapshot();
        const destination = snapshot.state.entities.find(
          (entry) => entry.objectId === declaration.at,
        )!;
        let participant = snapshot.state.entities.find((entry) => entry.objectId === actor)!;
        const arrived = () =>
          participant.pose.frameId === destination.pose.frameId &&
          participant.pose.frameVersion === destination.pose.frameVersion &&
          participant.pose.coordinates.every(
            (value, index) => value === destination.pose.coordinates[index],
          );
        if (arrived() && participant.movement?.status !== "active") continue;
        const required = participant.movement?.status === "active" ? 3 : 2;
        if (commands.length > SCENARIO_LIMITS.steps - required)
          throw new Error("Session step limit reached");
        // Advances must increase; one millisecond is the native clock's smallest tick.
        const lastAdvance = commands.findLast(
          (input) => (input as { kind?: string }).kind === "advance",
        ) as { to: bigint } | undefined;
        const drainAt =
          lastAdvance && lastAdvance.to >= snapshot.state.simulationTime
            ? lastAdvance.to + 1n
            : snapshot.state.simulationTime;
        // Drain pending decisions before travel, so a same-time decision cannot undo arrival.
        await step({
          kind: "advance",
          key: `approach-decide-${commands.length}`,
          mode: "fast-forward",
          to: drainAt,
        });
        participant = (await host.snapshot()).state.entities.find(
          (entry) => entry.objectId === actor,
        )!;
        if (arrived() && participant.movement?.status !== "active") continue;
        if (participant.movement?.status === "active") {
          await step({
            kind: "advance",
            key: `approach-finish-${commands.length}`,
            mode: "fast-forward",
            to: movementCompletionTime(participant.movement.segment),
          });
          participant = (await host.snapshot()).state.entities.find(
            (entry) => entry.objectId === actor,
          )!;
          if (arrived()) continue;
        }
        await step({
          kind: "command",
          key: `approach-${commands.length}`,
          type: "movement.start",
          version: 1,
          via: { actor, capability: "brief.travel@1" },
          payload: {
            objectId: actor,
            destination: { kind: "pose", pose: destination.pose },
            unitsPerSecond: 1000n,
          },
        });
      }
    }),
    confront: exclusive(async (id: string, action?: "wait" | "act") => {
      const declaration = pack.confrontations?.find((entry) => entry.id === id);
      if (!declaration) throw new Error("Unknown confrontation");
      available(id, declaration.residentId);
      const before = encounterState.find((entry) => entry.id === id)?.phase;
      await step({
        kind: "command",
        key: `confront-${commands.length}`,
        type: action ? "confrontation.act" : "confrontation.start",
        version: 1,
        via: { actor: declaration.playerId, capability: "brief.confront@1" },
        payload: { id, ...(action ? { action } : {}) },
      });
      if (encounterState.find((entry) => entry.id === id)?.phase === before)
        throw new Error("Confrontation refused: meet the resident at the encounter landmark");
    }),
    get facing() {
      return facing;
    },
    get interaction() {
      return interaction;
    },
    interact: exclusive(async () => {
      // docs/protocols/game-target.md defines interaction only for side-on views.
      if (!sideOn) throw new Error("Interaction is available only in side-on views");
      if (paused || busy) throw new Error("Session paused or busy");
      const state = current();
      const position = state.entities.find((entry) => entry.objectId === player.objectId)!.pose
        .coordinates;
      const candidates = [
        ...pack.layout.objects,
        ...pack.layout.actors.filter((entry) => entry.id !== player.objectId),
      ]
        .map((entry) => ({
          entry,
          x: BigInt(
            state.entities.find((entity) => entity.objectId === entry.id)?.pose.coordinates[0] ??
              entry.at[0]!,
          ),
        }))
        .filter(({ x }) => (x - BigInt(position[0]!)) * BigInt(facing) > 0n)
        .sort((a, b) =>
          a.x === b.x ? a.entry.id.localeCompare(b.entry.id) : (a.x < b.x ? -1 : 1) * facing,
        );
      const entry = candidates[0]?.entry;
      if (!entry) return null;
      let text: string;
      if (pack.layout.actors.some((actor) => actor.id === entry.id)) {
        busy = true;
        try {
          text = (await host.talk({ actorId: entry.id, text: "Hello" })).text;
        } finally {
          busy = false;
        }
      } else {
        await step({
          kind: "ask",
          key: `interact-${commands.length}`,
          actor: entry.id,
          question: "What is here?",
        });
        text = entry.sentence || entry.sourceId;
      }
      if (entry.withheld) text = `${text}${/[.!?]$/u.test(text) ? "" : "."} ${entry.withheld}`;
      interaction = { id: entry.id, text };
      target?.applyCues([{ highlight: entry.id, caption: text }]);
      return interaction;
    }),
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
    move: exclusive(move),
    moveBy: exclusive(async (delta: bigint[]) => {
      const entity = current().entities.find((entry) => entry.objectId === player.objectId)!;
      await move(
        entity.pose.coordinates.map((value, index) => BigInt(value) + (delta[index] ?? 0n)),
      );
    }),
    async finish(): Promise<ScenarioRun> {
      const run = await host.finish();
      const scenario = decodeScenario(pack.scenario);
      const runs = new Map([[run.name, run]]);
      // Declared variants run from genesis in their own hosts, as the simulator's scenario run does
      // (packages/simulator/src/scenario/run.ts), before assertions and equivalences read them.
      for (const [index, variant] of scenario.variants.entries()) {
        const variantHost = await hostFor(variant.name);
        for (const step of pack.scenario.variants![index]!.steps) await variantHost.step(step);
        runs.set(variant.name, await variantHost.finish());
      }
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
