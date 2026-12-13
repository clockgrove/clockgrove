import path from "node:path";
import { previewSeedProjection } from "@clockgrove/simulator";
import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { briefPack } from "../../../packages/simulator/cli/brief-pack.js";
import { briefScenario, briefSidecars } from "../../../packages/simulator/cli/brief-scenario.js";
import type { NamedBrief } from "../../../packages/simulator/cli/commands/brief.js";
import { checkBrief } from "../../../packages/simulator/cli/commands/brief.js";
import { packPorts, ports } from "../../../packages/simulator/cli/ports.js";
import { createSession, replayFeedback } from "../src/session.js";
import type { TargetPack } from "../src/target.js";

it("loads a built fixture through host/client loopback, validates movement and replays commands", async () => {
  const checked = await checkBrief.run({
    "--brief": path.resolve(import.meta.dirname, "../../../worlds/fixture/world-brief.yaml"),
  });
  if (checked.status !== "ok") throw new Error("Fixture brief refused");
  const brief = (checked.result as { brief: NamedBrief }).brief;
  const source = await briefPack(brief);
  const preview = await previewSeedProjection(source, ports);
  if (!preview.ok) throw new Error(preview.error.message);
  source.manifest.expectedSeedProjectionHash = preview.value.actual;
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(built.error.message);
  const sidecars = briefSidecars(brief);
  const pack = {
    artifact: built.value.artifact,
    source,
    scenario: briefScenario(brief, { id: source.manifest.id, version: source.manifest.version }),
    layout: sidecars["map.json"],
    cues: {},
  } as TargetPack;
  const session = await createSession(pack);
  const replay = await createSession(pack);
  try {
    expect(session.current().pack).toEqual({
      id: source.manifest.id,
      version: source.manifest.version,
    });
    expect(
      session.current().entities.find((entry) => entry.objectId === "brief.player")!.pose
        .coordinates,
    ).toEqual(["0", "0"]);
    await expect(
      session.step({ kind: "command", key: "bad", type: "invalid", version: 1, payload: {} }),
    ).rejects.toThrow();
    expect(session.commands).toEqual([]);
    for (const step of pack.scenario.steps) await session.step(step);
    expect(
      session.current().entities.find((entry) => entry.objectId === "brief.player")!.pose
        .coordinates,
    ).toEqual(["300", "100"]);
    expect(String(session.current().simulationTime)).toBe("60009");
    // This host-only replay ignores the image; replay:quest separately checks actual browser capture.
    expect(
      await replayFeedback(pack, {
        format: "world-feedback/1",
        pack: session.current().pack!,
        playerId: "brief.player",
        note: "Lamp arrival needs a clearer sign",
        position: ["300", "100"],
        tick: "60009",
        nearest: { id: "brief.actor-1", label: "beacon.master" },
        screenshot: { mimeType: "image/png", base64: "" },
        commands: session.commands,
      }),
    ).toEqual({ tick: "60009", position: ["300", "100"] });
    for (const step of session.commands) await replay.step(step);
    expect(replay.current()).toEqual(session.current());
    session.pause();
    await expect(session.move([0n, 0n])).rejects.toThrow("paused");
    expect(session.commands).toHaveLength(pack.scenario.steps.length);
    await replay.move([310n, 100n]);
    expect(
      replay.current().entities.find((entry) => entry.objectId === "brief.player")!.pose
        .coordinates,
    ).toEqual(["310", "100"]);
    const result = await session.finish();
    expect(result.eventCounts["movement.completed"]).toBe(9);
  } finally {
    session.close();
    replay.close();
  }
});
