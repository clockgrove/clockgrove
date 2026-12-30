import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { EpisodeRecordedPayload } from "@clockgrove/contracts";
import {
  type DecisionTrace,
  physicalWorldState,
  reduceWorldEvent,
  type WorldBehaviorPolicy,
  type WorldEvent,
} from "@clockgrove/domain";
import { scoreUtility } from "@clockgrove/kernel";
import { buildWorldPack, decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { briefPack } from "../cli/brief-pack.js";
import type { NamedBrief } from "../cli/commands/brief.js";
import {
  createInMemoryWorldHost,
  createSimulatorPackPorts,
  previewSeedProjection,
  seedGenesis,
} from "../src/index.js";
import { REPO_ROOT } from "./cli/helpers.js";

const ports = {
  sha256: async (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex"),
};
const brief: NamedBrief = {
  format: "world-brief/1",
  name: "The gate",
  pitch: "A keeper challenges the visitor.",
  view: { dimension: "2d", camera: "overhead" },
  player: { id: "visitor", sentence: "A visitor", sheet: "" },
  actors: [{ id: "keeper", sentence: "The keeper", personality: "watchful" }],
  landmarks: [
    { id: "gate", sentence: "The gate", at: [0, 0], roles: [] },
    { id: "yard", sentence: "The yard", at: [10, 0], roles: [] },
    { id: "awning", sentence: "An awning", at: [1, 0], roles: [] },
  ],
  path: { sentence: "A path", reaches: ["gate", "yard"] },
  quest: [],
  sound: "quiet",
  confrontations: [
    {
      id: "challenge",
      kind: "standoff",
      resident: "keeper",
      at: "gate",
      trigger: { kind: "interact" },
      tell: "The keeper looks away.",
      outcomes: {
        win: { playerTo: "gate", residentTo: "yard", memory: "I yielded the gate." },
        lose: { playerTo: "yard", residentTo: "gate", memory: "The visitor retreated." },
      },
    },
  ],
};
const command = (key: string, action?: "wait" | "act") => ({
  kind: "command",
  key,
  type: action ? "confrontation.act" : "confrontation.start",
  version: 1,
  via: { actor: "brief.player", capability: "brief.confront@1" },
  payload: { id: "challenge", ...(action ? { action } : {}) },
});

async function confrontationWorld(nonOrigin = false) {
  const source = await briefPack(
    nonOrigin
      ? {
          ...brief,
          landmarks: brief.landmarks.map((landmark) =>
            landmark.id === "awning" ? { ...landmark, at: [20, 0] } : landmark,
          ),
          confrontations: brief.confrontations!.map((encounter) => ({
            ...encounter,
            at: "awning",
          })),
        }
      : brief,
  );
  source.manifest.components.push({ type: "clockgrove.shelter", version: 1 });
  // Author real food and a hungry resident so later utility decisions read the outcome memory.
  for (const entry of source.manifest.actors.filter((e) => e.id !== "brief.player")) {
    const actor = decodeResource(source.resources[entry.path]!, entry.path) as {
      overrides: unknown[];
    };
    actor.overrides.push(
      entry.id === "brief.actor-1"
        ? {
            type: "clockgrove.actor",
            version: 1,
            state: {
              integratedAt: 0n,
              meters: [
                {
                  name: "hunger",
                  value: 1000,
                  remainder: 0n,
                  perInterval: 0,
                  weight: 10000,
                  relief: "food",
                  reliefPerUnit: 1000,
                  urgent: 7000,
                  harm: 7000,
                },
                {
                  name: "wetness",
                  value: 0,
                  remainder: 0n,
                  perInterval: 100,
                  rain: true,
                  dryingPerInterval: 100,
                  weight: 5000,
                  relief: "shelter",
                  harm: 6000,
                },
              ],
            },
          }
        : { type: "clockgrove.resource", version: 1, state: { kind: "food", quantity: 1 } },
    );
    if (entry.id.startsWith("brief.landmark-") && (!nonOrigin || entry.id !== "brief.landmark-1"))
      actor.overrides.push({
        type: "clockgrove.shelter",
        version: 1,
        state: { rainProtection: 10000, coverRadius: 1n },
      });
    source.resources[entry.path] = encodeResource(actor);
    entry.sha256 = await ports.sha256(source.resources[entry.path]!);
  }
  const behavior = source.manifest.policies.find((e) => e.id === "brief.behavior")!;
  const document = decodeResource(source.resources[behavior.path]!, behavior.path) as {
    policy: WorldBehaviorPolicy;
  };

  source.resources[behavior.path] = encodeResource(document);
  behavior.sha256 = await ports.sha256(source.resources[behavior.path]!);
  const preview = await previewSeedProjection(source, ports);
  if (!preview.ok) throw new Error(JSON.stringify(preview.error));
  source.manifest.expectedSeedProjectionHash = preview.value.actual;
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const artifact = built.value.artifact;
  const seeded = await seedGenesis({ artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  return { source, artifact, seeded: seeded.value.bundle, policy: document.policy };
}

it("records both encounter outcomes in resident memory, replays placement, and cites that memory in the next decision", async () => {
  const { source, artifact, seeded } = await confrontationWorld();
  for (const actions of [["wait", "act"], ["act"], ["wait", "wait"]] as const) {
    const outcome = actions[actions.length - 1] === "act" && actions.length === 2 ? "win" : "lose";
    const host = await createInMemoryWorldHost({ artifact, source, genesis: seeded }, ports);
    const initial = await host.snapshot();
    const { via: _via, ...wrongPlayer } = command("wrong-player");
    await host.step(wrongPlayer);
    await host.step({ ...command("unknown"), payload: { id: "absent" } });
    await host.step({ ...command("malformed"), payload: { id: "challenge", extra: true } });
    expect((await host.snapshot()).state).toEqual(initial.state);
    await host.step({
      kind: "command",
      key: "rain",
      type: "world.weather.set",
      version: 2,
      payload: { rainIntensity: 10000 },
    });
    await host.step(command("start"));
    expect((await host.snapshot()).state.confrontations).toEqual([
      { id: "challenge", playerId: "brief.player", residentId: "brief.actor-1", phase: "tell" },
    ]);
    let beforeResolve = await host.snapshot();
    for (const [i, action] of actions.entries()) {
      beforeResolve = await host.snapshot();
      await host.step(command(`turn-${i}`, action));
    }
    const after = await host.snapshot();
    expect(after.state.confrontations).toEqual([
      { id: "challenge", playerId: "brief.player", residentId: "brief.actor-1", phase: outcome },
    ]);
    expect(after.state.confrontationMemories).toEqual([
      {
        id: "challenge",
        residentId: "brief.actor-1",
        outcome,
        memory: outcome === "win" ? "I yielded the gate." : "The visitor retreated.",
      },
    ]);
    expect(physicalWorldState(after.state).confrontationMemories).toBeUndefined();
    expect(
      after.state.entities
        .filter((e) => e.objectId === "brief.player" || e.objectId === "brief.actor-1")
        .map((e) => [e.objectId, e.pose.coordinates]),
    ).toEqual([
      ["brief.actor-1", outcome === "win" ? [10n, 0n] : [0n, 0n]],
      ["brief.player", outcome === "win" ? [0n, 0n] : [10n, 0n]],
    ]);
    expect(
      after.state.entities.filter((e) => e.actor).map((e) => [e.objectId, e.locationId]),
    ).toEqual([
      ["brief.actor-1", outcome === "win" ? "brief.landmark-2" : "brief.landmark-1"],
      ["brief.player", outcome === "win" ? "brief.landmark-1" : "brief.landmark-2"],
    ]);
    await host.step(command("again"));
    expect((await host.snapshot()).state).toEqual(after.state);
    await host.step({ kind: "restart", key: "restart" });
    expect((await host.snapshot()).state).toEqual(after.state);
    await host.step({ kind: "advance", key: "later", to: 60000n, mode: "fast-forward" });
    expect(
      (await host.snapshot()).state.entities
        .filter((e) => e.actor)
        .map((e) => e.actor!.meters.find((m) => m.rain)?.value ?? 0),
    ).toEqual([0, 0]);
    const run = await host.finish();
    if (!Array.isArray(run.events)) throw new Error("Encounter event records required");
    const events = run.events as readonly (WorldEvent & { eventId: string })[];
    const resolved = events.find((e) => e.type === "confrontation.resolved")!;
    const retained = reduceWorldEvent(
      {
        ...beforeResolve.state,
        entities: beforeResolve.state.entities.map((e) =>
          e.actor ? { ...e, locationId: "brief.landmark-3" as typeof e.objectId } : e,
        ),
      },
      resolved,
    );
    expect(retained.entities.filter((e) => e.actor).map((e) => e.locationId)).toEqual(
      outcome === "win"
        ? ["brief.landmark-2", "brief.landmark-3"]
        : ["brief.landmark-3", "brief.landmark-2"],
    );
    const episodes = (
      run.cognition!.episodes as unknown as readonly EpisodeRecordedPayload[]
    ).filter((e) => e.sourceEventType === "confrontation.resolved");
    expect(episodes).toHaveLength(1);
    const episode = episodes[0]!;
    expect([
      episode.provenance.ownerActorId,
      episode.label,
      episode.participants,
      episode.sourceEventId,
    ]).toEqual([
      "brief.actor-1",
      "direct",
      ["brief.actor-1", outcome === "win" ? "brief.landmark-2" : "brief.landmark-1"],
      resolved.eventId,
    ]);
    const later = (run.decisions as readonly { decision: DecisionTrace }[]).find(
      (entry) => entry.decision.objectId === "brief.actor-1",
    )!;
    expect(later.decision.memoryRefs).toEqual([`learned:${episode.episodeId}`]);
    expect(later.decision.selectedAction).toEqual({
      kind: "seek-food",
      targetObjectId: outcome === "win" ? "brief.landmark-2" : "brief.landmark-1",
    });
    expect(run.commands.find((c) => c.step === "again")!.outcome).toMatchObject({
      status: "refused",
    });
    expect(run.commands.slice(0, 3).map((c) => c.outcome)).toMatchObject([
      { status: "refused", code: "precondition-failed" },
      { status: "refused", code: "precondition-failed" },
      { status: "refused", code: "invalid-input" },
    ]);
    expect(run.replay.matches).toBe(true);
  }
});

it("reaches a non-origin encounter through generated travel and reconciles shelter occupancy in both outcomes", async () => {
  const { source, artifact, seeded } = await confrontationWorld(true);
  for (const outcome of ["win", "lose"] as const) {
    const host = await createInMemoryWorldHost({ artifact, source, genesis: seeded }, ports);
    for (const actor of ["brief.player", "brief.actor-1"]) {
      await host.step({
        kind: "command",
        key: `approach-${actor}`,
        type: "movement.start",
        version: 1,
        via: { actor, capability: "brief.travel@1" },
        payload: {
          objectId: actor,
          destination: {
            kind: "pose",
            pose: { frameId: "brief.frame", frameVersion: 1, coordinates: [20n, 0n] },
          },
          unitsPerSecond: 1000n,
        },
      });
      await host.step({
        kind: "advance",
        key: `arrive-${actor}`,
        mode: "fast-forward",
        to: actor === "brief.player" ? 20n : 40n,
      });
    }
    expect(
      (await host.snapshot()).state.entities
        .filter((e) => e.objectId === "brief.actor-1")
        .map((e) => [e.pose.coordinates, e.locationId]),
    ).toEqual([[[20n, 0n], "brief.landmark-3"]]);
    await host.step(command("start"));
    if (outcome === "win") await host.step(command("wait", "wait"));
    await host.step(command("resolve", "act"));
    const state = (await host.snapshot()).state;
    expect(state.confrontations?.[0]?.phase).toBe(outcome);
    expect(
      state.entities
        .filter((e) => e.objectId === "brief.actor-1")
        .map((e) => [e.pose.coordinates, e.locationId]),
    ).toEqual(outcome === "win" ? [[[10n, 0n], "brief.landmark-2"]] : [[[0n, 0n], undefined]]);
    await host.step({ kind: "restart", key: "reload" });
    expect((await host.snapshot()).state).toEqual(state);
    expect((await host.finish()).replay.matches).toBe(true);
  }
});

it("uses each fixture brief outcome as the resident's next destination with the outcome episode as evidence", async () => {
  const fixture = parse(
    await readFile(join(REPO_ROOT, "worlds/fixture/world-brief.yaml"), "utf8"),
  ) as NamedBrief;
  const source = await briefPack({
    ...fixture,
    confrontations: [
      ...fixture.confrontations!,
      { ...fixture.confrontations![0]!, id: "beacon.rematch" },
    ],
  });
  const preview = await previewSeedProjection(source, ports);
  if (!preview.ok) throw new Error(JSON.stringify(preview.error));
  source.manifest.expectedSeedProjectionHash = preview.value.actual;
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const artifact = built.value.artifact;
  const genesis = await seedGenesis({ artifact, source }, ports);
  if (!genesis.ok) throw new Error(JSON.stringify(genesis.error));
  for (const phase of [undefined, "win", "lose", "tell", "opening"] as const) {
    const active = phase === "tell" || phase === "opening";
    const outcome = active ? "win" : phase;
    const host = await createInMemoryWorldHost(
      { artifact, source, genesis: genesis.value.bundle },
      ports,
    );
    const travel = async (actor: string, coordinates: bigint[]) => {
      const entity = (await host.snapshot()).state.entities.find(
        (entry) => entry.objectId === actor,
      )!;
      await host.step({
        kind: "command",
        key: `travel-${actor}-${coordinates[0]}-${(await host.snapshot()).state.simulationTime}`,
        type: "movement.start",
        version: 1,
        via: { actor, capability: "brief.travel@1" },
        payload: {
          objectId: actor,
          destination: { kind: "pose", pose: { ...entity.pose, coordinates } },
          unitsPerSecond: 1000n,
        },
      });
    };
    if (outcome) {
      await travel("brief.player", [300n, 100n]);
      await travel("brief.actor-1", [300n, 100n]);
      await host.step({ kind: "advance", key: "meet", to: 1000n, mode: "fast-forward" });
      const input = (key: string, action?: "wait" | "act") => ({
        ...command(key, action),
        payload: { id: "beacon.challenge", ...(action ? { action } : {}) },
      });
      await host.step(input("start"));
      if (outcome === "win") await host.step(input("wait", "wait"));
      await host.step(input("resolve", "act"));
      await travel("brief.actor-1", [100n, 100n]);
      await host.step({ kind: "advance", key: "displaced", to: 2000n, mode: "fast-forward" });
    }
    if (active) {
      await travel("brief.player", [300n, 100n]);
      await travel("brief.actor-1", [300n, 100n]);
      await host.step({ kind: "advance", key: "rematch-meet", to: 3000n, mode: "fast-forward" });
      await host.step({ ...command("rematch"), payload: { id: "beacon.rematch" } });
      if (phase === "opening")
        await host.step({
          ...command("rematch-wait", "wait"),
          payload: { id: "beacon.rematch", action: "wait" },
        });
      expect((await host.snapshot()).state.confrontations?.[1]?.phase).toBe(phase);
    }
    await host.step({ kind: "advance", key: "later", to: 60000n, mode: "fast-forward" });
    await host.step({ kind: "advance", key: "return", to: 61000n, mode: "fast-forward" });
    expect(
      (await host.snapshot()).state.entities.find((entry) => entry.objectId === "brief.actor-1")!
        .pose.coordinates,
    ).toEqual(
      active
        ? [300n, 100n]
        : outcome === "win"
          ? [200n, 100n]
          : outcome === "lose"
            ? [300n, 100n]
            : [0n, 0n],
    );
    const run = await host.finish();
    const later = (run.decisions as readonly { decision: DecisionTrace }[]).find(
      (entry) =>
        entry.decision.objectId === "brief.actor-1" && entry.decision.simulationTime === 60000n,
    )!.decision;
    expect(later.selectedAction).toEqual(
      outcome && !active
        ? {
            kind: "investigate",
            targetObjectId: outcome === "win" ? "brief.landmark-3" : "brief.landmark-1",
          }
        : { kind: "stay" },
    );
    if (outcome) {
      const episodes = (
        run.cognition!.episodes as unknown as readonly EpisodeRecordedPayload[]
      ).filter((entry) => entry.sourceEventType === "confrontation.resolved");
      expect(episodes).toHaveLength(1);
      expect(later.memoryRefs).toEqual(active ? [] : [`learned:${episodes[0]!.episodeId}`]);
      expect(
        (run.events as unknown as readonly WorldEvent[]).find(
          (entry) => entry.type === "confrontation.resolved",
        )!.payload,
      ).toMatchObject({ outcome });
    } else expect(later.memoryRefs).toEqual([]);
    expect(run.replay.matches).toBe(true);
  }
});

it("refuses generated travel that moves a resident other than the capability holder", async () => {
  const source = await briefPack({
    ...brief,
    actors: [...brief.actors, { id: "spectator", sentence: "A spectator", personality: "quiet" }],
  });
  const preview = await previewSeedProjection(source, ports);
  if (!preview.ok) throw new Error(JSON.stringify(preview.error));
  source.manifest.expectedSeedProjectionHash = preview.value.actual;
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const artifact = built.value.artifact;
  const seeded = await seedGenesis({ artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const host = await createInMemoryWorldHost(
    { artifact, source, genesis: seeded.value.bundle },
    ports,
  );
  const move = (key: string, objectId: string) => ({
    kind: "command",
    key,
    type: "movement.start",
    version: 1,
    via: { actor: "brief.actor-1", capability: "brief.travel@1" },
    payload: {
      objectId,
      destination: {
        kind: "pose",
        pose: { frameId: "brief.frame", frameVersion: 1, coordinates: [25n, 0n] },
      },
      unitsPerSecond: 1000n,
    },
  });
  const before = (await host.snapshot()).state;
  await host.step(move("other", "brief.actor-2"));
  expect((await host.snapshot()).state).toEqual(before);
  await host.step(move("self", "brief.actor-1"));
  expect(
    (await host.snapshot()).state.entities.find((entry) => entry.objectId === "brief.actor-1")!.pose
      .coordinates,
  ).toEqual([25n, 0n]);
  const run = await host.finish();
  expect(run.commands.find((entry) => entry.step === "other")!.outcome).toEqual({
    status: "refused",
    code: "CAPABILITY_ACTOR_MISMATCH",
    path: "scenario.steps[0].payload.objectId",
    calls: 0,
    events: 0,
  });
  expect(run.commands.find((entry) => entry.step === "self")!.outcome).toMatchObject({
    status: "accepted",
  });
  expect(run.replay.matches).toBe(true);
});

it("does not look up encounter declarations when scoring an unrelated actor", async () => {
  const lookups = [];
  for (const count of [1, 8]) {
    const source = await briefPack({
      ...brief,
      actors: Array.from({ length: count + 1 }, (_, i) => ({
        ...brief.actors[0]!,
        id: `resident-${i}`,
      })),
      confrontations: Array.from({ length: count }, (_, i) => ({
        ...brief.confrontations![0]!,
        id: `challenge-${i}`,
        resident: `resident-${i}`,
      })),
    });
    const preview = await previewSeedProjection(source, ports);
    if (!preview.ok) throw new Error(JSON.stringify(preview.error));
    source.manifest.expectedSeedProjectionHash = preview.value.actual;
    const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
    if (!built.ok) throw new Error(JSON.stringify(built.error));
    const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
    if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
    const state = seeded.value.bundle.state;
    const behavior = source.manifest.policies.find((entry) => entry.id === "brief.behavior")!;
    const { policy } = decodeResource(source.resources[behavior.path]!, behavior.path) as {
      policy: WorldBehaviorPolicy;
    };
    let reads = 0;
    const declarations = policy.confrontations!.map((declaration) => ({
      ...declaration,
      get id() {
        reads++;
        return declaration.id;
      },
    }));
    const actor = state.entities.find((entry) => entry.objectId === `brief.actor-${count + 1}`)!;
    const result = scoreUtility(
      {
        ...state,
        confrontations: state.confrontations!.map((entry) => ({ ...entry, phase: "tell" })),
      },
      actor,
      state.simulationTime,
      { ...policy, confrontations: declarations },
      "unrelated-decision",
    );
    expect(result.trace.selectedAction).toEqual({ kind: "stay" });
    lookups.push(reads);
  }
  expect(lookups).toEqual([0, 0]);
});
