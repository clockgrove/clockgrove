import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { readPackDirectory, sdkSource } from "../../cli/pack-source.js";
import { packPorts, ports } from "../../cli/ports.js";
import { runScenario } from "../../src/index.js";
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

it("completes eight chapters waking eight actors within the assertion budget", async () => {
  const brief = parse(await readFile(join(REPO_ROOT, "worlds/fixture/world-brief.yaml"), "utf8"));
  brief.actors = Array.from({ length: 8 }, (_, index) => ({
    ...brief.actors[0],
    id: `actor-${index}`,
  }));
  brief.quest = Array.from({ length: 8 }, (_, index) => ({
    when: `Chapter ${index + 1}`,
    wakes: brief.actors.map((actor: { id: string }) => actor.id),
    cues: [],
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
});
