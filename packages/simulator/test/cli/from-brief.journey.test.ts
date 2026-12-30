import { execFile } from "node:child_process";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parse } from "yaml";
import { walk } from "../../cli/pack-source.js";
import { packOutputsDirectory } from "../../cli/reference.js";
import {
  packBuild,
  REPO_ROOT,
  readEnvelope,
  runExecutable,
  spawnExecutable,
  temporaryDirectory,
} from "./helpers.js";
import { search } from "./living-search.js";

let scratch: Awaited<ReturnType<typeof temporaryDirectory>>;
beforeAll(async () => {
  scratch = await temporaryDirectory();
});
afterAll(() => scratch.dispose());
const fixture = "worlds/fixture/world-brief.yaml";
const generate = (brief: string, out: string) =>
  runExecutable(["pack", "from-brief", "--brief", brief, "--out", out]);

it("generates byte-identical fixture source and artifacts with exact ordered quest destinations through the CLI", async () => {
  const first = join(scratch.path, "first");
  const second = join(scratch.path, "second");
  const spawned = await spawnExecutable(["pack", "from-brief", "--brief", fixture, "--out", first]);
  expect(spawned.exitCode, Buffer.from(spawned.stdout).toString()).toBe(0);
  expect(readEnvelope(spawned.stdout)).toMatchObject({ command: "pack from-brief", status: "ok" });
  expect((await generate(fixture, second)).exitCode).toBe(0);
  const files: Record<string, Uint8Array> = {};
  const again: Record<string, Uint8Array> = {};
  await walk(first, "", files);
  await walk(second, "", again);
  expect(again).toEqual(files);
  const firstArtifact = join(scratch.path, "first.artifact");
  const secondArtifact = join(scratch.path, "second.artifact");
  const a = await packBuild(first, firstArtifact);
  const b = await packBuild(second, secondArtifact);
  expect(a.run.exitCode).toBe(0);
  expect(b.run.exitCode).toBe(0);
  expect(b.envelope.result).toEqual(a.envelope.result);
  expect(await readFile(secondArtifact)).toEqual(await readFile(firstArtifact));
  const manifest = JSON.parse(await readFile(join(first, "manifest.json"), "utf8"));
  expect(manifest.assets).toEqual([]);
  const behavior = manifest.policies.find(({ id }: { id: string }) => id === "brief.behavior");
  expect(
    decodeResource(await readFile(join(first, "resources", behavior.path)), behavior.path),
  ).toMatchObject({
    policy: { environment: { phases: [{ drying: true, morning: true }] } },
  });
  expect(manifest.capabilities).toEqual([
    {
      id: "brief.travel",
      version: 1,
      kind: "influence",
      commands: [{ type: "movement.start", version: 1, actorField: "objectId" }],
    },
    {
      id: "brief.confront",
      version: 1,
      kind: "influence",
      commands: [
        { type: "confrontation.start", version: 1 },
        { type: "confrontation.act", version: 1 },
      ],
    },
    { id: "brief.inspect", version: 1, kind: "interpreted-perspective", commands: [] },
  ]);
  expect(manifest.expectedSeedProjectionHash).toMatch(/^[a-f0-9]{64}$/);
  const map = JSON.parse(await readFile(join(first, "map.json"), "utf8"));
  expect(map.format).toBe("clockgrove.brief-map/1");
  expect(
    map.places.map((place: { sourceId: string; at: number[] }) => [place.sourceId, place.at]),
  ).toEqual([
    ["beacon.lamp", [300, 100]],
    ["beacon.larder", [100, 100]],
    ["beacon.cistern", [200, 100]],
  ]);
  expect(map.path).toEqual({
    sentence: "A walk between food, water and the sheltering lamp.",
    reaches: ["beacon.larder", "beacon.cistern", "beacon.lamp"],
  });
  expect(
    map.objects.map(
      (object: { at: number[]; state: string; collider: unknown; soundEmitter: unknown }) => ({
        at: object.at,
        state: object.state,
        collider: object.collider,
        soundEmitter: object.soundEmitter,
      }),
    ),
  ).toEqual(
    [
      [300, 100],
      [100, 100],
      [200, 100],
    ].map((at) => ({
      at,
      state: "idle",
      collider: { kind: "box", size: [1, 1], at },
      soundEmitter: {
        mode: "silent",
        at,
        direction: "Rain outside the hall and footsteps near the lamp.",
      },
    })),
  );
  const presentation = JSON.parse(await readFile(join(first, "presentation.json"), "utf8"));
  expect(presentation.bindings).toEqual([
    { id: "brief.player", at: [0, 0], placeholder: "box" },
    { id: "brief.actor-1", at: [0, 0], placeholder: "box" },
    { id: "brief.landmark-1", at: [300, 100], placeholder: "box" },
    { id: "brief.landmark-2", at: [100, 100], placeholder: "box" },
    { id: "brief.landmark-3", at: [200, 100], placeholder: "box" },
  ]);
  const dialogue = JSON.parse(await readFile(join(first, "dialogue.json"), "utf8"));
  expect(dialogue.mode).toBe("scripted");
  expect(dialogue.actors).toEqual([
    {
      id: "brief.actor-1",
      sourceId: "beacon.master",
      lines: ["A mobile keeper who eats, drinks and remembers the cistern."],
    },
  ]);
  expect(dialogue.quest).toEqual([
    {
      id: "quest-1",
      when: "The keeper needs food, water or shelter from rain.",
      wakes: ["beacon.master"],
      cues: ["beacon.larder", "beacon.cistern", "beacon.lamp"],
      lines: [
        { actor: "brief.actor-1", text: "The keeper needs food, water or shelter from rain." },
      ],
    },
  ]);
  const quest = decodeResource(await readFile(join(first, "scenarios/quest.json")), "quest") as {
    steps: {
      type: string;
      payload: { objectId: string; destination: { pose: { coordinates: bigint[] } } };
    }[];
    assertions: unknown[];
  };
  expect(
    quest.steps
      .filter((step: { type: string }) => step.type === "movement.start")
      .map(
        (step: {
          payload: { objectId: string; destination: { pose: { coordinates: bigint[] } } };
        }) => [step.payload.objectId, step.payload.destination.pose.coordinates],
      ),
  ).toEqual([
    ["brief.player", [100n, 100n]],
    ["brief.player", [200n, 100n]],
    ["brief.player", [300n, 100n]],
    ["brief.player", [100n, 100n]],
    ["brief.actor-1", [100n, 100n]],
    ["brief.player", [200n, 100n]],
    ["brief.actor-1", [200n, 100n]],
    ["brief.player", [300n, 100n]],
    ["brief.actor-1", [300n, 100n]],
  ]);
  expect(quest.assertions).toContainEqual({
    id: "cue-visits-complete",
    kind: "eventCount",
    run: "main",
    eventType: "movement.completed",
    operator: "eq",
    value: 9,
  });
  const player = JSON.parse(await readFile(join(first, "resources/actors/1.json"), "utf8"));
  const keeper = JSON.parse(await readFile(join(first, "resources/actors/2.json"), "utf8"));
  expect(player.overrides).toContainEqual({
    type: "clockgrove.personality",
    version: 1,
    state: { traits: [], communicationStyle: "neutral", preferences: [], aversions: [] },
  });
  expect(keeper.overrides).toContainEqual({
    type: "clockgrove.personality",
    version: 1,
    state: {
      traits: ["Attentive and practical."],
      communicationStyle: "Attentive and practical.",
      preferences: [],
      aversions: [],
    },
  });
  const existing = await generate(fixture, first);
  expect(existing.exitCode).toBe(2);
  expect(readEnvelope(existing.stdout).refusal).toMatchObject({
    code: "OUT_EXISTS",
    path: "--out",
  });
});

it("keeps brief-check field paths and writes nothing for an invalid brief", async () => {
  const source = parse(await readFile(join(REPO_ROOT, fixture), "utf8"));
  source.quest[0].wakes = ["missing"];
  source.landmarks[1].at = [1.5, 100];
  const brief = join(scratch.path, "invalid.yaml");
  const out = join(scratch.path, "invalid-output");
  await writeFile(brief, JSON.stringify(source));
  const checked = await runExecutable(["brief", "check", "--brief", brief]);
  const generated = await generate(brief, out);
  expect(generated.exitCode).toBe(1);
  const expected = readEnvelope(checked.stdout);
  const actual = readEnvelope(generated.stdout);
  expect(actual.refusal).toEqual(expected.refusal);
  expect(actual.result).toEqual(expected.result);
  expect(actual.result).toMatchObject({
    errors: [
      { path: "landmarks[1].at[0]", code: "BRIEF_SCHEMA" },
      { path: "quest[0].wakes[0]", code: "BRIEF_UNKNOWN_REFERENCE" },
    ],
  });
  await expect(access(out)).rejects.toMatchObject({ code: "ENOENT" });
});

it("completes the generated quest through external Node and workerd conformance", async () => {
  const pack = join(scratch.path, "conformance");
  expect((await generate(fixture, pack)).exitCode).toBe(0);
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join(REPO_ROOT, "scripts/check-world-pack.mjs"), "--pack", pack],
      { cwd: REPO_ROOT },
    );
    const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
    expect(result.status).toBe("ok");
    expect(result.reports.map((report: { runtime: string }) => report.runtime)).toEqual([
      `node/${process.version}`,
      "Cloudflare-Workers (workerd)",
    ]);
    expect(result.reports[0].bundleHash).toBe(result.reports[1].bundleHash);
  } finally {
    await rm(packOutputsDirectory(pack), { recursive: true, force: true });
  }
});

it("builds a 3d scene with no landmarks or quest and separately scoped player IDs", async () => {
  const source = parse(await readFile(join(REPO_ROOT, fixture), "utf8"));
  source.view = { dimension: "3d" };
  source.player = { id: "../same" };
  source.actors = [{ id: "../same", personality: "Quiet" }];
  source.landmarks = [];
  source.confrontations = [];
  source.path = {};
  source.quest = [];
  const brief = join(scratch.path, "scene.yaml");
  const out = join(scratch.path, "scene");
  await writeFile(brief, JSON.stringify(source));
  const run = await generate(brief, out);
  expect(run.exitCode, Buffer.from(run.stdout).toString()).toBe(0);
  const built = await packBuild(out, join(scratch.path, "scene.artifact"));
  expect(built.run.exitCode, Buffer.from(built.run.stdout).toString()).toBe(0);
  const map = JSON.parse(await readFile(join(out, "map.json"), "utf8"));
  expect(map.places).toEqual([]);
  const policy = JSON.parse(await readFile(join(out, "resources/policies/3.json"), "utf8"));
  expect(policy).not.toHaveProperty("games");
});

it("generates well-formed Personality strings within UTF-16 bounds", async () => {
  for (const [label, words, traits, style] of [
    ["boundary", `${"a".repeat(511)}🌊`, ["a".repeat(511), "🌊"], "a".repeat(511)],
    ["emoji", "🌊".repeat(300), ["🌊".repeat(44), "🌊".repeat(256)], "🌊".repeat(256)],
  ] as const) {
    const source = parse(await readFile(join(REPO_ROOT, fixture), "utf8"));
    source.actors[0].personality = words;
    const brief = join(scratch.path, `${label}.yaml`);
    const out = join(scratch.path, label);
    await writeFile(brief, JSON.stringify(source));
    const run = await generate(brief, out);
    expect(run.exitCode, Buffer.from(run.stdout).toString()).toBe(0);
    const keeper = JSON.parse(await readFile(join(out, "resources/actors/2.json"), "utf8"));
    const state = keeper.overrides.find(
      (entry: { type: string }) => entry.type === "clockgrove.personality",
    ).state;
    expect(state.traits).toEqual(traits);
    expect(state.communicationStyle).toBe(style);
    expect(state.communicationStyle.isWellFormed()).toBe(true);
  }
});

it("preserves safe-integer landmark coordinates in executable packs without conversion", async () => {
  for (const [coordinate, visited] of [
    [140737488355329, false],
    [Number.MAX_SAFE_INTEGER, true],
    [-Number.MAX_SAFE_INTEGER, true],
  ] as const) {
    const source = parse(await readFile(join(REPO_ROOT, fixture), "utf8"));
    source.confrontations = [];
    source.landmarks[0].at = [coordinate, 0];
    if (!visited) {
      source.path = {};
      source.quest = [];
    }
    const brief = join(scratch.path, `range-${coordinate}.yaml`);
    const out = join(scratch.path, `range-${coordinate}`);
    await writeFile(brief, JSON.stringify(source));
    expect((await runExecutable(["brief", "check", "--brief", brief])).exitCode).toBe(0);
    const run = await generate(brief, out);
    expect(readEnvelope(run.stdout).refusal).toBeNull();
    expect(run.exitCode).toBe(0);
    const object = decodeResource(
      await readFile(join(out, "resources/actors/3.json")),
      "landmark",
    ) as {
      placement: { coordinates: bigint[] };
    };
    expect(object.placement.coordinates).toEqual([BigInt(coordinate), 0n]);
    const map = JSON.parse(await readFile(join(out, "map.json"), "utf8"));
    expect(map.places[0].at).toEqual([coordinate, 0]);
    expect(map.objects[0].collider.at).toEqual([coordinate, 0]);
    const presentation = JSON.parse(await readFile(join(out, "presentation.json"), "utf8"));
    expect(
      presentation.bindings.find((entry: { id: string }) => entry.id === "brief.landmark-1").at,
    ).toEqual([coordinate, 0]);
    expect(
      (await packBuild(out, join(scratch.path, `range-${coordinate}.artifact`))).run.exitCode,
    ).toBe(0);
  }
});

it("generates side-on paths and collider anchors in the brief's own ground coordinates", async () => {
  const brief = parse(await readFile(join(REPO_ROOT, fixture), "utf8"));
  brief.view.camera = "side-on";
  for (const landmark of brief.landmarks) landmark.at[1] = 0;
  const file = join(scratch.path, "side-on.yaml");
  await writeFile(file, JSON.stringify(brief));
  const out = join(scratch.path, "side-on");
  const generated = await generate(file, out);
  expect(generated.exitCode, Buffer.from(generated.stdout).toString()).toBe(0);
  const map = JSON.parse(await readFile(join(out, "map.json"), "utf8"));
  expect(map.view.camera).toBe("side-on");
  expect(map.path.reaches).toEqual(["beacon.larder", "beacon.cistern", "beacon.lamp"]);
  expect(map.objects.map((object: { collider: unknown }) => object.collider)).toEqual([
    { kind: "box", size: [1, 1], at: [300, 0] },
    { kind: "box", size: [1, 1], at: [100, 0] },
    { kind: "box", size: [1, 1], at: [200, 0] },
  ]);
});

it("lets a visitor walk through joined places and return to finish the quest", async () => {
  const file = join(scratch.path, "joined.yaml");
  const out = join(scratch.path, "joined");
  await writeFile(
    file,
    `format: world-brief/1
name: Tide watch
pitch: Check the river and report back.
view: {dimension: 2d}
player: {}
places:
  - {name: Quay, description: Boats rock in their berths.}
  - {name: Steps, description: A rusted rail leads down.}
  - {name: River, description: The tide has turned.}
landmarks: [{id: bell}]
quest: [{cues: [bell]}]
`,
  );
  const generated = await generate(file, out);
  expect(generated.exitCode, Buffer.from(generated.stdout).toString()).toBe(0);
  const manifest = JSON.parse(await readFile(join(out, "manifest.json"), "utf8"));
  expect(manifest.spaces.map(({ id }: { id: string }) => id)).toEqual([
    "brief.map",
    "brief.map-2",
    "brief.map-3",
  ]);
  const steps = [
    { player: 1, kind: "move", exit: "Steps" },
    { player: 1, kind: "move", exit: "River" },
    { player: 1, kind: "move", exit: "Steps" },
    { player: 1, kind: "move", exit: "Quay" },
    { player: 1, kind: "offer", act: { kind: "examine", target: "brief.landmark-1" } },
  ];
  const replay = await search(out, ["--game", "quest", "--steps", JSON.stringify(steps)]);
  expect(replay).toMatchObject({ status: "ok", result: { ending: "complete" } });
});
