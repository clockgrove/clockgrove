import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { readPackDirectory, sdkSource } from "../../cli/pack-source.js";
import { packPorts, ports } from "../../cli/ports.js";
import { createInMemoryWorldHost, runScenario, seedGenesis } from "../../src/index.js";
import { REPO_ROOT, readEnvelope, runExecutable, temporaryDirectory } from "./helpers.js";

let scratch: Awaited<ReturnType<typeof temporaryDirectory>>;
beforeAll(async () => {
  scratch = await temporaryDirectory();
});
afterAll(() => scratch.dispose());

it("activates every quest chapter independently of empty or occupied cues", async () => {
  const brief = parse(await readFile(join(REPO_ROOT, "worlds/fixture/world-brief.yaml"), "utf8"));
  brief.quest = [
    { when: "The keeper needs food, water or shelter from rain.", wakes: ["beacon.master"] },
    {
      when: "The keeper needs food, water or shelter from rain.",
      wakes: ["beacon.master"],
      cues: ["beacon.lamp", "beacon.lamp"],
    },
  ];
  const input = join(scratch.path, "chapters.json");
  const output = join(scratch.path, "chapters");
  await writeFile(input, JSON.stringify(brief));
  const generated = await runExecutable(["pack", "from-brief", "--brief", input, "--out", output]);
  expect(readEnvelope(generated.stdout).refusal).toBeNull();
  expect(generated.exitCode).toBe(0);
  const files = await readPackDirectory(output);
  const source = sdkSource(files);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(built.error.message);
  const scenario = decodeResource(files.scenarios[0]!.bytes, "quest");
  const run = await runScenario({ source, artifact: built.value.artifact, scenario }, ports);
  if (!run.ok) throw new Error(run.error.message);
  expect(run.value.bundle.runs[0]!.answers).toEqual([
    {
      step: "quest-1-wake-1",
      actor: "brief.actor-1",
      question: "The keeper needs food, water or shelter from rain.",
      mode: "cognitive",
      answer: "The keeper needs food, water or shelter from rain.",
      cited: [],
      withheld: [],
    },
    {
      step: "quest-2-wake-1",
      actor: "brief.actor-1",
      question: "The keeper needs food, water or shelter from rain.",
      mode: "cognitive",
      answer: "The keeper needs food, water or shelter from rain.",
      cited: [],
      withheld: [],
    },
  ]);
  expect(run.value.bundle.assertions.every((entry) => entry.passed)).toBe(true);
});

it("groups eight actors at fifteen cues into a bounded executable quest", async () => {
  const brief = parse(await readFile(join(REPO_ROOT, "worlds/fixture/world-brief.yaml"), "utf8"));
  brief.actors = Array.from({ length: 8 }, (_, index) => ({
    ...brief.actors[0],
    id: `beacon.master-${index + 1}`,
  }));
  brief.quest[0].wakes = brief.actors.map((actor: { id: string }) => actor.id);
  brief.quest[0].cues = Array.from({ length: 15 }, (_, index) =>
    index % 2 ? "beacon.cistern" : "beacon.larder",
  );
  const input = join(scratch.path, "group.json");
  const output = join(scratch.path, "group");
  await writeFile(input, JSON.stringify(brief));
  const generated = await runExecutable(["pack", "from-brief", "--brief", input, "--out", output]);
  expect(readEnvelope(generated.stdout).refusal).toBeNull();
  expect(generated.exitCode).toBe(0);
  const scenario = JSON.parse(await readFile(join(output, "scenarios/quest.json"), "utf8"));
  expect(scenario.steps).toHaveLength(165);
  expect(
    scenario.steps
      .slice(14, 24)
      .map((step: { type?: string; kind: string }) => step.type ?? step.kind),
  ).toEqual([
    "movement.start",
    "movement.start",
    "movement.start",
    "movement.start",
    "movement.start",
    "movement.start",
    "movement.start",
    "movement.start",
    "movement.start",
    "advance",
  ]);
  expect(scenario.assertions).toContainEqual({
    id: "cue-visits-complete",
    kind: "eventCount",
    run: "main",
    eventType: "movement.completed",
    operator: "eq",
    value: 138,
  });
});

it("normalizes YAML block quest lines after truncation with an executable fallback", async () => {
  const brief = parse(await readFile(join(REPO_ROOT, "worlds/fixture/world-brief.yaml"), "utf8"));
  brief.quest = ["A literal block keeps its newline.\n", " ".repeat(1024) + "later"].map(
    (when) => ({
      when,
      wakes: ["beacon.master"],
      cues: [],
    }),
  );
  const input = join(scratch.path, "block.yaml");
  const output = join(scratch.path, "block");
  await writeFile(input, stringify(brief));
  const checked = await runExecutable(["brief", "check", "--brief", input]);
  expect(checked.exitCode).toBe(0);
  const generated = await runExecutable(["pack", "from-brief", "--brief", input, "--out", output]);
  expect(readEnvelope(generated.stdout).refusal).toBeNull();
  expect(generated.exitCode).toBe(0);
  const files = await readPackDirectory(output);
  const source = sdkSource(files);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(built.error.message);
  const scenario = decodeResource(files.scenarios[0]!.bytes, "quest");
  const run = await runScenario({ source, artifact: built.value.artifact, scenario }, ports);
  if (!run.ok) throw new Error(run.error.message);
  expect(
    run.value.bundle.runs[0]!.answers!.map(({ question, answer }) => [question, answer]),
  ).toEqual([
    ["A literal block keeps its newline.", "A literal block keeps its newline."],
    ["beacon.master", "beacon.master"],
  ]);
  expect(run.value.bundle.assertions.every((entry) => entry.passed)).toBe(true);
});

it("completes eight chapters waking eight actors through three ordered cues within scenario bounds", async () => {
  const brief = parse(await readFile(join(REPO_ROOT, "worlds/fixture/world-brief.yaml"), "utf8"));
  brief.actors = Array.from({ length: 8 }, (_, index) => ({
    ...brief.actors[0],
    id: `actor-${index}`,
  }));
  brief.quest = Array.from({ length: 8 }, (_, index) => ({
    when: `Chapter ${index + 1}`,
    wakes: brief.actors.map((actor: { id: string }) => actor.id),
    cues: ["beacon.larder", "beacon.cistern", "beacon.lamp"],
  }));
  const input = join(scratch.path, "many-wakes.json");
  const output = join(scratch.path, "many-wakes");
  await writeFile(input, JSON.stringify(brief));
  const generated = await runExecutable(["pack", "from-brief", "--brief", input, "--out", output]);
  expect(readEnvelope(generated.stdout).refusal).toBeNull();
  expect(generated.exitCode).toBe(0);
  const files = await readPackDirectory(output);
  const source = sdkSource(files);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(built.error.message);
  const scenario = decodeResource(files.scenarios[0]!.bytes, "quest");
  const run = await runScenario({ source, artifact: built.value.artifact, scenario }, ports);
  if (!run.ok) throw new Error(run.error.message);
  expect(run.value.bundle.runs[0]!.answers!.map(({ answer }) => answer)).toEqual(
    Array.from({ length: 8 }, (_, chapter) =>
      Array<string>(8).fill(`Chapter ${chapter + 1}`),
    ).flat(),
  );
  expect(run.value.bundle.assertions.map(({ id, passed }) => ({ id, passed }))).toEqual([
    { id: "quest-wakes-complete", passed: true },
    { id: "cue-visits-complete", passed: true },
  ]);
  const raw = scenario as { steps: { kind: string; commands?: unknown[] }[] };
  expect(raw.steps).toHaveLength(119);
  const commands = run.value.bundle.runs[0]!.commands.filter(
    (entry) => entry.type === "movement.start",
  );
  expect(
    commands.map((entry) => {
      const payload = entry.payload as {
        objectId: string;
        destination: { pose: { coordinates: bigint[] } };
      };
      return [payload.objectId, payload.destination.pose.coordinates];
    }),
  ).toEqual([
    ["brief.player", [100n, 100n]],
    ["brief.player", [200n, 100n]],
    ["brief.player", [300n, 100n]],
    ...Array.from({ length: 8 }, () =>
      [100n, 200n, 300n].flatMap((x) => [
        ["brief.player", [x, 100n]],
        ...Array.from({ length: 8 }, (_, actor) => [`brief.actor-${actor + 1}`, [x, 100n]]),
      ]),
    ).flat(),
  ]);
  const first = raw.steps[0]!;
  expect(first.kind).toBe("batch");
  for (const invalid of [
    { kind: "batch", key: "nested", commands: first.commands },
    { kind: "ask", key: "unprepared", actor: "brief.actor-1", question: "unexpected" },
    first.commands![0],
  ]) {
    const malformed = structuredClone(scenario) as typeof raw;
    malformed.steps[0]!.commands!.push(invalid);
    const refused = await runScenario(
      { source, artifact: built.value.artifact, scenario: malformed },
      ports,
    );
    expect(refused).toMatchObject({ ok: false, error: { code: "INVALID_STEP" } });
  }
});

it("completes 128 alternating cues without wakes within the root step bound", async () => {
  const brief = parse(await readFile(join(REPO_ROOT, "worlds/fixture/world-brief.yaml"), "utf8"));
  brief.path.reaches = [];
  brief.quest = [
    {
      when: "Visit every cue in order.",
      wakes: [],
      cues: Array.from({ length: 128 }, (_, index) =>
        index % 2 ? "beacon.cistern" : "beacon.larder",
      ),
    },
  ];
  const input = join(scratch.path, "alternating.json");
  const output = join(scratch.path, "alternating");
  await writeFile(input, JSON.stringify(brief));
  const generated = await runExecutable(["pack", "from-brief", "--brief", input, "--out", output]);
  expect(readEnvelope(generated.stdout).refusal).toBeNull();
  expect(generated.exitCode).toBe(0);
  const files = await readPackDirectory(output);
  const source = sdkSource(files);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(built.error.message);
  const scenario = decodeResource(files.scenarios[0]!.bytes, "quest");
  const run = await runScenario({ source, artifact: built.value.artifact, scenario }, ports);
  if (!run.ok) throw new Error(run.error.message);
  expect(
    run.value.bundle.runs[0]!.commands.filter((entry) => entry.type === "movement.start").map(
      (entry) => {
        const payload = entry.payload as {
          objectId: string;
          destination: { pose: { coordinates: bigint[] } };
        };
        return [payload.objectId, payload.destination.pose.coordinates];
      },
    ),
  ).toEqual(
    Array.from({ length: 128 }, (_, index) => ["brief.player", [index % 2 ? 200n : 100n, 100n]]),
  );
  expect(run.value.bundle.assertions.map(({ id, passed }) => ({ id, passed }))).toEqual([
    { id: "cue-visits-complete", passed: true },
  ]);
});

it("completes 128 alternating wake and cue chapters within the root step bound", async () => {
  const brief = parse(await readFile(join(REPO_ROOT, "worlds/fixture/world-brief.yaml"), "utf8"));
  brief.path.reaches = [];
  brief.quest = Array.from({ length: 128 }, (_, index) => ({
    when: `Visit cue ${index + 1}.`,
    wakes: ["beacon.master"],
    cues: [index % 2 ? "beacon.cistern" : "beacon.larder"],
  }));
  const input = join(scratch.path, "mixed.json");
  const output = join(scratch.path, "mixed");
  await writeFile(input, JSON.stringify(brief));
  const generated = await runExecutable(["pack", "from-brief", "--brief", input, "--out", output]);
  expect(readEnvelope(generated.stdout).refusal).toBeNull();
  expect(generated.exitCode).toBe(0);
  const files = await readPackDirectory(output);
  const source = sdkSource(files);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(built.error.message);
  const scenario = decodeResource(files.scenarios[0]!.bytes, "quest");
  const raw = scenario as { steps: { kind: string; steps?: { key: string }[] }[] };
  expect(raw.steps.map((step) => step.kind)).toEqual(["sequence", "sequence", "advance"]);
  const seeded = await seedGenesis({ source, artifact: built.value.artifact }, ports);
  if (!seeded.ok) throw new Error(seeded.error.message);
  const host = await createInMemoryWorldHost(
    { source, artifact: built.value.artifact, genesis: seeded.value.bundle, scenario },
    ports,
  );
  for (const step of raw.steps) await host.step(step);
  const hosted = await host.finish();
  expect(raw.steps.flatMap((step) => step.steps?.map((member) => member.key) ?? [])).toEqual(
    Array.from({ length: 128 }, (_, index) => [
      `quest-${index + 1}-wake-1`,
      `quest-${index + 1}-cue-1-player`,
      `quest-${index + 1}-cue-1-actor-1`,
    ]).flat(),
  );
  const run = await runScenario({ source, artifact: built.value.artifact, scenario }, ports);
  if (!run.ok) throw new Error(run.error.message);
  expect(hosted.answers).toEqual(run.value.bundle.runs[0]!.answers);
  expect(hosted.finalStateHash).toBe(run.value.bundle.runs[0]!.finalStateHash);
  expect(run.value.bundle.runs[0]!.answers).toEqual(
    Array.from({ length: 128 }, (_, index) => ({
      step: `quest-${index + 1}-wake-1`,
      actor: "brief.actor-1",
      question: `Visit cue ${index + 1}.`,
      mode: "cognitive",
      answer: `Visit cue ${index + 1}.`,
      cited: [],
      withheld: [],
    })),
  );
  expect(
    run.value.bundle.runs[0]!.commands.filter((entry) => entry.type === "movement.start").map(
      (entry) => {
        const payload = entry.payload as {
          objectId: string;
          destination: { pose: { coordinates: bigint[] } };
        };
        return [payload.objectId, payload.destination.pose.coordinates];
      },
    ),
  ).toEqual(
    Array.from({ length: 128 }, (_, index) => [
      ["brief.player", [index % 2 ? 200n : 100n, 100n]],
      ["brief.actor-1", [index % 2 ? 200n : 100n, 100n]],
    ]).flat(),
  );
  expect(run.value.bundle.assertions.map(({ id, passed }) => ({ id, passed }))).toEqual([
    { id: "quest-wakes-complete", passed: true },
    { id: "cue-visits-complete", passed: true },
  ]);
});
