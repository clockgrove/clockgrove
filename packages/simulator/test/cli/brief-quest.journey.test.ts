import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parse } from "yaml";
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
