import { createHash } from "node:crypto";
import type { EpisodeRecordedPayload } from "@clockgrove/contracts";
import { type DecisionTrace, physicalWorldState } from "@clockgrove/domain";
import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { briefPack } from "../cli/brief-pack.js";
import type { NamedBrief } from "../cli/commands/brief.js";
import {
  createInMemoryWorldHost,
  createSimulatorPackPorts,
  previewSeedProjection,
  seedGenesis,
} from "../src/index.js";

const ports = {
  sha256: async (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex"),
};
const brief: NamedBrief = {
  format: "world-brief/1",
  name: "The gate",
  pitch: "A keeper challenges the visitor.",
  view: { dimension: "2d", camera: "top-down" },
  player: { id: "visitor", sentence: "A visitor", sheet: "" },
  actors: [{ id: "keeper", sentence: "The keeper", personality: "watchful" }],
  landmarks: [
    { id: "gate", sentence: "The gate", at: [0, 0], roles: [] },
    { id: "yard", sentence: "The yard", at: [10, 0], roles: [] },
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

it("records both encounter outcomes in resident memory, replays placement, and cites that memory in the next decision", async () => {
  const source = await briefPack(brief);
  const preview = await previewSeedProjection(source, ports);
  if (!preview.ok) throw new Error(JSON.stringify(preview.error));
  source.manifest.expectedSeedProjectionHash = preview.value.actual;
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const artifact = built.value.artifact;
  const seeded = await seedGenesis({ artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  for (const actions of [["wait", "act"], ["act"], ["wait", "wait"]] as const) {
    const outcome = actions[actions.length - 1] === "act" && actions.length === 2 ? "win" : "lose";
    const host = await createInMemoryWorldHost(
      { artifact, source, genesis: seeded.value.bundle },
      ports,
    );
    const initial = await host.snapshot();
    const { via: _via, ...wrongPlayer } = command("wrong-player");
    await host.step(wrongPlayer);
    await host.step({ ...command("unknown"), payload: { id: "absent" } });
    await host.step({ ...command("malformed"), payload: { id: "challenge", extra: true } });
    expect((await host.snapshot()).state).toEqual(initial.state);
    await host.step(command("start"));
    expect((await host.snapshot()).state.confrontations).toEqual([
      { id: "challenge", phase: "tell" },
    ]);
    for (const [i, action] of actions.entries()) await host.step(command(`turn-${i}`, action));
    const after = await host.snapshot();
    expect(after.state.confrontations).toEqual([{ id: "challenge", phase: outcome }]);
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
    await host.step(command("again"));
    expect((await host.snapshot()).state).toEqual(after.state);
    await host.step({ kind: "restart", key: "restart" });
    expect((await host.snapshot()).state).toEqual(after.state);
    await host.step({ kind: "advance", key: "later", to: 60000n, mode: "fast-forward" });
    const run = await host.finish();
    const events = run.events as readonly { type: string; eventId: string }[];
    const resolved = events.find((e) => e.type === "confrontation.resolved")!;
    const episodes = (run.cognition!.episodes as readonly EpisodeRecordedPayload[]).filter(
      (e) => e.sourceEventType === "confrontation.resolved",
    );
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
