import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { WebGraybox } from "../src/graybox.js";
import { loadPack } from "../src/load.js";
import { createSession, feedbackBytes, readFeedback, replayFeedback } from "../src/session.js";
import type { Cue, GameTarget, TargetPack } from "../src/target.js";

// Steps of the fixture quest whose events include movement.completed: 9 arrivals in 17 steps.
const ARRIVAL_STEPS = [0, 2, 4, 7, 8, 10, 11, 13, 14];
// Arrivals in a variant made of the quest's first two steps.
const VARIANT_ARRIVALS = 1;

async function loadCliFixture(briefText?: string) {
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
    const briefFile = path.join(directory, "brief.yaml");
    if (briefText !== undefined) await writeFile(briefFile, briefText);
    for (const args of [
      [
        "pack",
        "from-brief",
        "--brief",
        briefText === undefined ? path.join(root, "worlds/fixture/world-brief.yaml") : briefFile,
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
  // A capture adapter: records each cue application and attaches a fixed PNG to captured feedback.
  const delivered: (readonly Cue[])[] = [];
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==";
  const capture: GameTarget = {
    loadPack: async () => {},
    renderState: () => {},
    applyCues: (cues) => void delivered.push(cues),
    captureFeedback: async (record) => ({
      ...record,
      screenshot: { mimeType: "image/png", base64: png },
    }),
  };
  const session = await createSession(pack, capture);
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
    // One delivery per step: the mapped cue for each step that completes a movement, else none.
    const arrivals = new Set(ARRIVAL_STEPS);
    expect(delivered).toEqual(
      pack.scenario.steps.map((_, index) =>
        arrivals.has(index) ? [pack.cues["movement.completed"]] : [],
      ),
    );
    for (const step of session.commands) await replay.step(step);
    expect(replay.current()).toEqual(session.current());
    session.pause();
    // The record the session captures, through the feedback codec, replays to the same state.
    const captured = await session.feedback("Lamp arrival needs a clearer sign");
    expect(captured).toEqual({
      format: "world-feedback/1",
      pack: { id: (pack.artifact as { packId: string }).packId, version: "1.0.0" },
      playerId: "brief.player",
      note: "Lamp arrival needs a clearer sign",
      position: ["300", "100"],
      tick: "60009",
      nearest: { id: "brief.actor-1", label: "beacon.master" },
      commands: pack.scenario.steps,
      screenshot: { mimeType: "image/png", base64: png },
    });
    const decoded = readFeedback(feedbackBytes(captured));
    expect(decoded).toEqual(captured);
    expect(await replayFeedback(pack, decoded)).toEqual({
      tick: "60009",
      position: ["300", "100"],
    });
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
  await expectVariantsRun(pack);
});

// Landmark coordinates are any safe integers, in or out of the declared view (world-brief.md).
it.each([
  ["far outside the view", [-100_000, 2_500], [300, 100]],
  ["at the safe-integer limits", [-(2 ** 53 - 1), -(2 ** 53 - 1)], [2 ** 53 - 1, 2 ** 53 - 1]],
])("fits the overhead graybox to landmarks %s", async (_, larder, lamp) => {
  const fixture = await readFile(
    path.resolve(import.meta.dirname, "../../../worlds/fixture/world-brief.yaml"),
    "utf8",
  );
  const pack = await loadCliFixture(
    fixture.replace("at: [100, 100]", `at: [${larder}]`).replace("at: [300, 100]", `at: [${lamp}]`),
  );
  const places = [...pack.layout.places, ...pack.layout.objects];
  expect(places.map((entry) => entry.at)).toEqual(expect.arrayContaining([larder, lamp]));
  // A recording 2D context: the real graybox draws the session's scene into it.
  const [width, height] = [960, 640];
  let labels = new Map<string, number[]>();
  const rects: { name: string | symbol; args: number[] }[] = [];
  const context = new Proxy(
    {},
    {
      get:
        (_target, name) =>
        (first: unknown, ...rest: number[]) => {
          // Each frame starts by filling the whole background; keep only the latest frame.
          if (name === "fillRect" && rest[1] === width) [rects.length, labels] = [0, new Map()];
          if (name === "fillText") labels.set(String(first), rest);
          if (name === "fillRect" || name === "strokeRect")
            rects.push({ name, args: [Number(first), ...rest] });
        },
      set: () => true,
    },
  );
  const canvas = { width, height, getContext: () => context } as unknown as HTMLCanvasElement;
  const session = await createSession(pack, new WebGraybox(canvas, { dataset: {} } as HTMLElement));
  try {
    const markers = [...labels].filter(([label]) => !label.startsWith("tick "));
    expect(markers).toHaveLength(places.length + pack.layout.actors.length);
    for (const [label, [x, y]] of markers) {
      // Each label starts 12 px right of its marker's centre, which stays inside the 40 px margin.
      expect(x! - 12, label).toBeGreaterThanOrEqual(40);
      expect(x! - 12, label).toBeLessThanOrEqual(width - 40);
      expect(y, label).toBeGreaterThanOrEqual(0);
      expect(y, label).toBeLessThanOrEqual(height);
    }
    for (const { args } of rects) expect(args.every(Number.isFinite), String(args)).toBe(true);
    // Every one-unit landmark collider keeps #1186's 16 px minimum outline.
    const outlines = rects.filter(
      ({ name, args: [, , w, h] }) => name === "strokeRect" && w === 16 && h === 16,
    );
    expect(outlines).toHaveLength(places.filter((entry) => entry.collider).length);
  } finally {
    session.close();
  }
});

/** finish() runs declared variants, so assertions naming them pass or fail on their own runs. */
async function expectVariantsRun(pack: TargetPack) {
  const steps = pack.scenario.steps.slice(0, 2);
  const withVariant = (value: number): TargetPack => ({
    ...pack,
    scenario: {
      ...pack.scenario,
      variants: [{ name: "copy", steps }],
      assertions: [
        ...((pack.scenario as { assertions?: unknown[] }).assertions ?? []),
        {
          id: "copy-arrivals",
          kind: "eventCount",
          run: "copy",
          eventType: "movement.completed",
          operator: "eq",
          value,
        },
      ],
    } as TargetPack["scenario"],
  });
  for (const [value, passes] of [
    [VARIANT_ARRIVALS, true],
    [VARIANT_ARRIVALS + 1, false],
  ] as const) {
    const session = await createSession(withVariant(value));
    try {
      for (const step of pack.scenario.steps) await session.step(step);
      if (passes) expect((await session.finish()).name).toBe("main");
      else await expect(session.finish()).rejects.toThrow('"id":"copy-arrivals"');
    } finally {
      session.close();
    }
  }
}
