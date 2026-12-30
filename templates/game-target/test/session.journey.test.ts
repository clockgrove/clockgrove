import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { COMMANDS } from "../../../packages/simulator/cli/commands/index.js";
import { runCli } from "../../../packages/simulator/cli/main.js";
import { publishPack } from "../../../packages/simulator/cli/published-artifact.js";
import { SOUND, sha256 } from "../../../packages/simulator/test/fixtures/authored-lighthouse.js";
import { WebGraybox } from "../src/graybox.js";
import { loadPack } from "../src/load.js";
import { createSession, feedbackBytes, readFeedback, replayFeedback } from "../src/session.js";
import type { Cue, GameTarget, LayoutEntry, TargetPack } from "../src/target.js";

// Steps of the fixture quest whose events include movement.completed: 9 arrivals in 17 steps.
const ARRIVAL_STEPS = [0, 2, 4, 7, 8, 10, 11, 13, 14];
// Arrivals in a variant made of the quest's first two steps.
const VARIANT_ARRIVALS = 1;

const fixturePacks = new Map<string | undefined, TargetPack>();
afterAll(() => fixturePacks.clear());

async function loadCliFixture(briefText?: string, author?: (pack: string) => Promise<void>) {
  const cached = fixturePacks.get(briefText);
  if (cached) return structuredClone(cached);
  const root = path.resolve(import.meta.dirname, "../../..");
  const directory = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "game-target-"));
  const pack = path.join(directory, "pack");
  const artifact = path.join(directory, "artifact.json");
  const server = createServer(async (request, response) => {
    // Only the published files, by name: a request's own path never reaches the file system.
    const name = ["artifact.json", "map.json", "presentation.json"].find(
      (file) => request.url === `/${file}`,
    );
    if (!name) return void response.writeHead(404).end();
    try {
      response.end(await readFile(path.join(directory, "page/pack", name)));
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
      if (args[1] === "build") await author?.(pack);
      // In this process: a CLI start of its own per command takes most of this file's time.
      const said: string[] = [];
      const say = (text: Uint8Array | string) => void said.push(Buffer.from(text).toString());
      expect(await runCli(args, COMMANDS, { stdout: say, stderr: say }), said.join()).toBe(0);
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
    await publishPack(path.join(directory, "page"), { pack, artifact }, []);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture server address");
    const loaded = await loadPack(`http://127.0.0.1:${address.port}`);
    fixturePacks.set(briefText, loaded);
    return structuredClone(loaded);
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
  const landmark = (id: string, at: number[]): LayoutEntry => ({
    id,
    sourceId: id,
    at,
    collider: { kind: "box", size: [1, 1], at },
  });
  const withheld = "You can open this in the world.";
  const objects = [landmark("larder", larder), { ...landmark("lamp", lamp), withheld }];
  const player = { id: "player", sourceId: "player", at: [0, 0] };
  const pack = {
    layout: {
      view: { size: [1000, 1000], dimension: "2d", camera: "overhead" },
      places: [],
      objects,
      actors: [player],
    },
  } as unknown as TargetPack;
  // A recording 2D context: the graybox draws one frame into it.
  const [width, height] = [960, 640];
  const labels = new Map<string, number[]>();
  const rects: { name: string | symbol; args: number[] }[] = [];
  const context = new Proxy(
    {},
    {
      get:
        (_target, name) =>
        (first: unknown, ...rest: number[]) => {
          if (name === "fillText") labels.set(String(first), rest);
          if (name === "fillRect" || name === "strokeRect")
            rects.push({ name, args: [Number(first), ...rest] });
        },
      set: () => true,
    },
  );
  const canvas = { width, height, getContext: () => context } as unknown as HTMLCanvasElement;
  const notices = { textContent: "" } as HTMLElement;
  const graybox = new WebGraybox(canvas, { dataset: {} } as HTMLElement, notices);
  await graybox.loadPack(pack);
  // Beside the canvas, so no edge of it can cut the message off, wherever the lamp stands.
  expect(notices.textContent).toBe("lamp: You can open this in the world.");
  // The player stands at the scene's far corner, as coordinate strings, not at its layout origin.
  graybox.renderState({
    simulationTime: 0n,
    entities: [{ objectId: "player", pose: { coordinates: lamp.map((value) => String(-value)) } }],
  } as unknown as Parameters<WebGraybox["renderState"]>[0]);
  const markers = [...labels].filter(([label]) => !label.startsWith("tick "));
  expect(markers.map(([label]) => label)).toEqual([
    "object: larder",
    "object: lamp",
    "player: player",
  ]);
  for (const [label, [x, y]] of markers) {
    // Each label starts 12 px right of its marker's centre, which stays inside the 40 px margin.
    expect(x! - 12, label).toBeGreaterThanOrEqual(40);
    expect(x! - 12, label).toBeLessThanOrEqual(width - 40);
    expect(y, label).toBeGreaterThanOrEqual(0);
    expect(y, label).toBeLessThanOrEqual(height);
  }
  for (const { args } of rects) expect(args.every(Number.isFinite), String(args)).toBe(true);
  // Both one-unit colliders keep #1186's 16 px minimum outline.
  const outlines = rects.filter(
    ({ name, args: [, , w, h] }) => name === "strokeRect" && w === 16 && h === 16,
  );
  expect(outlines).toHaveLength(2);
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

it("replays saved local confrontation input and refuses mismatched or malformed histories", async () => {
  const pack = await loadCliFixture();
  let value: string | null = null;
  const storage = {
    getItem: () => value,
    setItem: (_key: string, next: string) => {
      value = next;
    },
  };
  const first = await createSession(pack, undefined, storage);
  try {
    await first.approach("beacon.challenge");
    await first.confront("beacon.challenge");
    await first.confront("beacon.challenge", "wait");
    const restored = await createSession(pack, undefined, storage);
    try {
      expect(restored.current()).toEqual(first.current());
      expect(restored.confrontations[0]?.phase).toBe("opening");
      await restored.confront("beacon.challenge", "act");
      const completed = await createSession(pack, undefined, storage);
      try {
        expect(completed.current()).toEqual(restored.current());
        expect(completed.confrontations[0]?.phase).toBe("win");
      } finally {
        completed.close();
      }
    } finally {
      restored.close();
    }
    value = JSON.stringify({ artifact: "wrong", commands: [] });
    await expect(createSession(pack, undefined, storage)).rejects.toThrow("another artifact");
    for (const malformed of ["broken", "null", "false", "0", '""', ""]) {
      value = malformed;
      await expect(createSession(pack, undefined, storage)).rejects.toThrow();
    }
  } finally {
    first.close();
  }
});

it("keeps failed outcome saves recoverable without publishing unsaved state", async () => {
  const pack = await loadCliFixture();
  let value: string | null = null;
  let full = false;
  const storage = {
    getItem: () => value,
    setItem: (_key: string, next: string) => {
      if (full) throw new DOMException("Storage full", "QuotaExceededError");
      value = next;
    },
  };
  const rendered: unknown[] = [];
  const target: GameTarget = {
    loadPack: async () => {},
    renderState: (scene) => void rendered.push(structuredClone(scene)),
    applyCues: () => {},
    captureFeedback: async () => {
      throw new Error("No capture");
    },
  };
  const session = await createSession(pack, target, storage);
  try {
    await session.approach("beacon.challenge");
    await session.confront("beacon.challenge");
    const before = structuredClone(session.current());
    const history = value;
    const commands = structuredClone(session.commands);
    const frames = rendered.length;
    full = true;
    await expect(session.confront("beacon.challenge", "act")).rejects.toThrow("Storage full");
    expect(session.confrontations[0]?.phase).toBe("tell");
    expect(session.current()).toEqual(before);
    expect(session.commands).toEqual(commands);
    expect(rendered.slice(frames)).toEqual([]);
    expect(value).toBe(history);
    const reload = await createSession(pack, undefined, storage);
    try {
      expect(reload.current()).toEqual(before);
      expect(reload.confrontations[0]?.phase).toBe("tell");
    } finally {
      reload.close();
    }
    full = false;
    await session.confront("beacon.challenge", "act");
    expect(session.confrontations[0]?.phase).toBe("lose");
    const completed = await createSession(pack, undefined, storage);
    try {
      expect(completed.current()).toEqual(session.current());
      expect(completed.confrontations[0]?.phase).toBe("lose");
    } finally {
      completed.close();
    }
  } finally {
    session.close();
  }
});

it("rejects stale writers before replacing a completed outcome", async () => {
  const pack = await loadCliFixture();
  let value: string | null = null;
  const storage = {
    getItem: () => value,
    setItem: (_key: string, next: string) => {
      value = next;
    },
  };
  const session = await createSession(pack, undefined, storage);
  const stale = await createSession(pack, undefined, storage);
  try {
    await session.approach("beacon.challenge");
    await session.confront("beacon.challenge");
    await session.confront("beacon.challenge", "act");
    const outcome = value;
    await expect(stale.move([1n, 0n])).rejects.toThrow("changed in another session");
    expect(stale.commands).toEqual([]);
    expect(stale.confrontations[0]?.phase).toBe("ready");
    expect(value).toBe(outcome);
    const completed = await createSession(pack, undefined, storage);
    try {
      expect(completed.current()).toEqual(session.current());
      expect(completed.confrontations[0]?.phase).toBe("lose");
    } finally {
      completed.close();
    }
  } finally {
    session.close();
    stale.close();
  }
});

it("runs an input sent while a move is in flight after that move instead of refusing it as busy", async () => {
  const pack = await loadCliFixture();
  const session = await createSession(pack);
  try {
    // Two inputs in one task: the second arrives while the first move is between its steps.
    await Promise.all([session.move([310n, 100n]), session.move([320n, 100n])]);
    expect(session.commands).toHaveLength(4);
    expect(
      session.current().entities.find((entry) => entry.objectId === "brief.player")!.pose
        .coordinates,
    ).toEqual(["320", "100"]);
  } finally {
    session.close();
  }
});

it("keeps a finished session terminal across repeated inputs without changing persisted history", async () => {
  const pack = await loadCliFixture();
  let value: string | null = null;
  const storage = {
    getItem: () => value,
    setItem: (_key: string, next: string) => {
      value = next;
    },
  };
  const session = await createSession(pack, undefined, storage);
  try {
    for (const step of pack.scenario.steps) await session.step(step);
    await session.finish();
    const before = structuredClone(session.current());
    const commands = structuredClone(session.commands);
    const saved = value;
    for (const destination of [
      [310n, 100n],
      [320n, 100n],
    ]) {
      await expect(session.move(destination)).rejects.toThrow("world host is terminal");
      expect(session.commands).toEqual(commands);
      expect(session.current()).toEqual(before);
      expect(value).toBe(saved);
    }
  } finally {
    session.close();
  }
});

it("keeps already-arrived participants still, serializes relative displacement, and protects an engaged resident", async () => {
  const fixture = await readFile(
    new URL("../../../worlds/fixture/world-brief.yaml", import.meta.url),
    "utf8",
  );
  const second = fixture
    .slice(fixture.indexOf("  - id: beacon.challenge"))
    .replace("id: beacon.challenge", "id: beacon.second")
    .replace("at: beacon.lamp", "at: beacon.cistern");
  const pack = await loadCliFixture(fixture + second);
  const session = await createSession(pack);
  try {
    await Promise.all([session.moveBy([10n, 0n]), session.moveBy([10n, 0n])]);
    expect(session.commands).toHaveLength(4);
    expect(
      session.current().entities.find((entry) => entry.objectId === "brief.player")!.pose
        .coordinates,
    ).toEqual(["20", "0"]);
    await session.move([300n, 100n]);
    await session.approach("beacon.challenge");
    expect(session.commands).toHaveLength(8);
    await session.approach("beacon.challenge");
    expect(session.commands).toHaveLength(8);
    await session.confront("beacon.challenge");
    await expect(session.approach("beacon.second")).rejects.toThrow("Resident is engaged");
    await expect(session.confront("beacon.second")).rejects.toThrow("Resident is engaged");
    expect(session.commands).toHaveLength(9);
    await session.confront("beacon.challenge", "act");
    await session.step({
      kind: "command",
      key: "displace-resident",
      type: "movement.start",
      version: 1,
      via: { actor: "brief.actor-1", capability: "brief.travel@1" },
      payload: {
        objectId: "brief.actor-1",
        destination: {
          kind: "pose",
          pose: { frameId: "brief.frame", frameVersion: 1, coordinates: [0n, 0n] },
        },
        unitsPerSecond: 1000n,
      },
    });
    await session.step({ kind: "advance", key: "decide-return", mode: "fast-forward", to: 60000n });
    await session.approach("beacon.challenge");
    await session.approach("beacon.second");
    await session.confront("beacon.second");
    expect(session.confrontations.map((entry) => entry.phase)).toEqual(["lose", "tell"]);
  } finally {
    session.close();
  }
});

it("starts a shared-resident encounter at the accepted travel bound after an earlier loss", async () => {
  const fixture = JSON.parse(
    execFileSync(
      process.execPath,
      [
        path.resolve(import.meta.dirname, "../../../packages/simulator/cli/clockgrove.mjs"),
        "brief",
        "check",
        "--brief",
        path.resolve(import.meta.dirname, "../../../worlds/fixture/world-brief.yaml"),
      ],
      { encoding: "utf8", timeout: 30_000 },
    ),
  ).result.brief;
  for (const landmark of fixture.landmarks) landmark.at = [0, 0];
  fixture.landmarks.find((entry: { id: string }) => entry.id === "beacon.cistern").at = [60000, 0];
  fixture.confrontations.push({
    ...structuredClone(fixture.confrontations[0]),
    id: "beacon.second",
    at: "beacon.cistern",
  });
  const session = await createSession(await loadCliFixture(JSON.stringify(fixture)));
  try {
    await session.approach("beacon.challenge");
    await session.confront("beacon.challenge");
    await session.confront("beacon.challenge", "act");
    await session.approach("beacon.second");
    await session.confront("beacon.second");
    expect(session.confrontations.map((entry) => entry.phase)).toEqual(["lose", "tell"]);
    expect(
      session
        .current()
        .entities.filter((entry) => ["brief.player", "brief.actor-1"].includes(entry.objectId))
        .map((entry) => entry.pose.coordinates),
    ).toEqual([
      ["60000", "0"],
      ["60000", "0"],
    ]);
  } finally {
    session.close();
  }
});

it("does not restart a resident walk completed by the approach decision advance", async () => {
  const fixture = await readFile(
    new URL("../../../worlds/fixture/world-brief.yaml", import.meta.url),
    "utf8",
  );
  const second = fixture
    .slice(fixture.indexOf("  - id: beacon.challenge"))
    .replace("id: beacon.challenge", "id: beacon.second");
  const arrivals: Cue[] = [];
  const session = await createSession(await loadCliFixture(fixture + second), {
    loadPack: async () => {},
    renderState: () => {},
    applyCues: (cues) => void arrivals.push(...cues),
    captureFeedback: () => Promise.reject(new Error("No capture in this journey")),
  });
  try {
    await session.approach("beacon.challenge");
    await session.confront("beacon.challenge");
    await session.confront("beacon.challenge", "act");
    await session.move([300n, 100n]);
    await session.step({
      kind: "command",
      key: "displace-resident",
      type: "movement.start",
      version: 1,
      via: { actor: "brief.actor-1", capability: "brief.travel@1" },
      payload: {
        objectId: "brief.actor-1",
        destination: {
          kind: "pose",
          pose: {
            frameId: "brief.frame",
            frameVersion: 1,
            coordinates: [0n, 0n],
          },
        },
        unitsPerSecond: 1000n,
      },
    });
    await session.step({ kind: "advance", key: "decide-return", mode: "fast-forward", to: 60000n });
    await session.step({
      kind: "advance",
      key: "nearly-returned",
      mode: "fast-forward",
      to: 60315n,
    });
    const before = session.commands.length;
    await session.approach("beacon.second");
    expect(session.commands.slice(before)).toEqual([
      { kind: "advance", key: `approach-decide-${before}`, mode: "fast-forward", to: 60316n },
    ]);
    expect(
      session.current().entities.find((entry) => entry.objectId === "brief.actor-1")!.pose
        .coordinates,
    ).toEqual(["300", "100"]);
    await session.confront("beacon.second");
    expect(session.confrontations.map((entry) => entry.phase)).toEqual(["lose", "tell"]);
    expect(arrivals).toHaveLength(5);
  } finally {
    session.close();
  }
});

it("refuses movement submitted while paused even when resumed in the same task", async () => {
  const session = await createSession(await loadCliFixture());
  try {
    session.pause();
    const movement = session.move([10n, 0n]);
    session.resume();
    await expect(movement).rejects.toThrow("paused");
    expect(session.commands).toEqual([]);
    expect(
      session.current().entities.find((entry) => entry.objectId === "brief.player")!.pose
        .coordinates,
    ).toEqual(["0", "0"]);
  } finally {
    session.close();
  }
});

it("keeps saved facing for interaction after a movement save fails", async () => {
  const brief = (
    await readFile(new URL("../../../worlds/fixture/world-brief.yaml", import.meta.url), "utf8")
  )
    .replace("camera: overhead", "camera: side-on")
    .replaceAll(", 100]", ", 0]");
  const pack = await loadCliFixture(brief);
  let saved: string | null = null;
  let full = false;
  const faces: number[] = [];
  const target: GameTarget = {
    loadPack: async () => {},
    renderState: () => {},
    applyCues: () => {},
    face: (value) => void faces.push(value),
    captureFeedback: async () => {
      throw new Error("No capture");
    },
  };
  const session = await createSession(pack, target, {
    getItem: () => saved,
    setItem: (_key, value) => {
      if (full) throw new Error("Storage full");
      saved = value;
    },
  });
  try {
    await session.move([150n, 0n]);
    full = true;
    await expect(session.move([140n, 0n])).rejects.toThrow("Storage full");
    full = false;
    expect((await session.interact())?.id).toBe("brief.landmark-3");
    expect(session.facing).toBe(1);
    expect(faces).toEqual([1]);
  } finally {
    session.close();
  }
});

// Issue 2227: a page with no world behind it can't keep a secret, so it names the world instead.
it("says a thing whose recording the pack carries can be opened in the world", async () => {
  const brief = (
    await readFile(new URL("../../../worlds/fixture/world-brief.yaml", import.meta.url), "utf8")
  )
    .replace("camera: overhead", "camera: side-on")
    // The space tells this brief from the side-on one above: fixtures are kept by their brief.
    .replaceAll(", 100]", ", 0] ");
  const pack = await loadCliFixture(brief, async (directory) => {
    const media = {
      kind: "recording",
      transcript: "Low at nine.",
      assetId: "brief.tide",
      file: "a.m4a",
    };
    const about = { name: "larder", description: "A larder." };
    const policy = JSON.stringify({
      type: "clockgrove.visitor-policy",
      schemaVersion: 1,
      entrySpaceId: "brief.map",
      spaces: [{ id: "brief.map", name: "hall", description: "A hall.", exits: [] }],
      entities: [{ id: "brief.landmark-2", ...about, media }],
    });
    await writeFile(path.join(directory, "resources/policies/visitors.json"), policy);
    await rm(path.join(directory, "resources/policies/3.json"));
    await mkdir(path.join(directory, "media"));
    await writeFile(path.join(directory, "media/a.m4a"), SOUND);
    const file = path.join(directory, "manifest.json");
    const manifest = JSON.parse(await readFile(file, "utf8"));
    const entry = { id: "brief.visitors", path: "policies/visitors.json", version: 1 };
    manifest.policies = manifest.policies.filter(({ id }: { id: string }) => id !== entry.id);
    manifest.policies.push({ ...entry, sha256: sha256(Buffer.from(policy)) });
    await writeFile(file, JSON.stringify(manifest));
  });
  const session = await createSession(pack);
  try {
    expect(await session.interact()).toEqual({
      id: "brief.landmark-2",
      text: "A holder of finite food for the keeper. You can open this in the world.",
    });
  } finally {
    session.close();
  }
});
