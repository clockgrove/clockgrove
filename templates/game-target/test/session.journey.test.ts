import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadPack } from "../src/load.js";
import { createSession, replayFeedback } from "../src/session.js";
import type { Cue, GameTarget } from "../src/target.js";

async function loadCliFixture() {
  const root = path.resolve(import.meta.dirname, "../../..");
  const directory = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "game-target-"));
  const pack = path.join(directory, "pack");
  const artifact = path.join(directory, "artifact.json");
  const server = createServer(async (request, response) => {
    const files: Record<string, string> = {
      "/artifact.json": artifact,
      "/map.json": path.join(pack, "map.json"),
      "/presentation.json": path.join(pack, "presentation.json"),
    };
    const file = files[request.url ?? ""];
    if (!file) return void response.writeHead(404).end();
    try {
      response.end(await readFile(file));
    } catch {
      response.writeHead(500).end();
    }
  });
  try {
    for (const args of [
      [
        "pack",
        "from-brief",
        "--brief",
        path.join(root, "worlds/fixture/world-brief.yaml"),
        "--out",
        pack,
      ],
      ["pack", "build", "--pack", pack, "--out", artifact],
    ]) {
      execFileSync(
        process.execPath,
        [path.join(root, "packages/simulator/cli/clockgrove.mjs"), ...args],
        {
          cwd: root,
          timeout: 30_000,
          stdio: "pipe",
        },
      );
    }
    const file = path.join(pack, "presentation.json");
    const presentation = JSON.parse(await readFile(file, "utf8"));
    presentation.cues = {
      "movement.completed": {
        highlight: "brief.landmark-3",
        soundCueId: "fixture.arrival",
        caption: "Arrived at the lamp",
      },
    };
    await writeFile(file, JSON.stringify(presentation));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture server address");
    return await loadPack(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}

it("loads the CLI artifact file through host/client loopback, validates movement and replays commands", async () => {
  const pack = await loadCliFixture();
  expect(pack.layout.view).toMatchObject({ dimension: "2d", size: [1000, 1000] });
  expect(pack.layout.actors[0]).toMatchObject({
    id: "brief.player",
    sourceId: "beacon.visitor",
    at: [0, 0],
  });
  expect(pack.cues).toEqual({
    "movement.completed": {
      highlight: "brief.landmark-3",
      soundCueId: "fixture.arrival",
      caption: "Arrived at the lamp",
    },
  });
  const session = await createSession(pack);
  // The template's adapter seam: records what a renderer would be told to present.
  const applied: (readonly Cue[])[] = [];
  const recorder: GameTarget = {
    loadPack: async () => {},
    renderState: () => {},
    applyCues: (cues) => void applied.push(cues),
    captureFeedback: () => Promise.reject(new Error("No capture in this journey")),
  };
  const replay = await createSession(pack, recorder);
  try {
    expect(session.current().pack).toEqual({
      id: (pack.artifact as { packId: string }).packId,
      version: "1.0.0",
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
    const appliedBefore = applied.length;
    await replay.move([310n, 100n]);
    // One application per move, and the arrival cue survives the move's follow-up advance step.
    expect(applied.slice(appliedBefore)).toEqual([[pack.cues["movement.completed"]]]);
    // Interaction is defined only for side-on views; this overhead world refuses it unrecorded.
    const recorded = replay.commands.length;
    await expect(replay.interact()).rejects.toThrow("only in side-on views");
    expect(replay.commands).toHaveLength(recorded);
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
