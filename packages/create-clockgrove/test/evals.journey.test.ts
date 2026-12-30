// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 1
// test-claim: The source plugin has balanced, well-formed loading cases and a machine-scored playable task.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

const skill = z.object({
  type: z.literal("tool_used"),
  tool: z.literal("Skill"),
  input_match: z.literal("make-a-world"),
  name: z.string().min(1),
});

const loading = skill.extend({ arm: z.literal("both") });
const fileCheck = z.strictObject({
  name: z.string().min(1),
  type: z.literal("regex"),
  target: z.strictObject({ source: z.literal("file"), path: z.string().min(1) }),
  pattern: z.string().min(1),
  flags: z.enum(["i", "m"]).optional(),
});
const execution = z.object({
  prompt: z.string().trim().min(1),
  max_turns: z.int().positive(),
  timeout_seconds: z.int().positive(),
});
const header = z.object({ schema_version: z.literal("1.0"), name: z.string().min(1) });
const loadingCase = header
  .extend({
    tags: z.tuple([z.literal("loading")]),
    runs: z.literal(1),
    execution: execution.extend({ allowed_tools: z.tuple([z.literal("Skill")]) }).strict(),
    graders: z.tuple([
      z.union([
        loading.extend({ min: z.literal(1) }).strict(),
        loading.extend({ min: z.literal(0), max: z.literal(0) }).strict(),
      ]),
    ]),
  })
  .strict();
const taskCase = header
  .extend({
    tags: z.tuple([z.literal("task")]),
    execution: execution.extend({ allowed_tools: z.array(z.string()) }).strict(),
    graders: z.tuple([
      skill.extend({ arm: z.literal("with-only") }).strict(),
      fileCheck,
      fileCheck,
      z.strictObject({
        name: z.string(),
        type: z.literal("file_exists"),
        path: z.literal("harbor/web/index.html"),
      }),
      fileCheck,
    ]),
  })
  .strict();

it("validates every Claude case and rejects a near miss missing its zero ceiling", async () => {
  const root = path.resolve(import.meta.dirname, "../plugin/evals");
  const prompts = new Set<string>();
  let positives = 0;
  for (const name of await readdir(root)) {
    if (name === "results") continue;
    if (name === "beacon" || name === "living") continue;
    const data = parse(await readFile(path.join(root, name, "case.yaml"), "utf8"));
    expect(data.name).toBe(name);
    const {
      execution,
      graders: [grader],
    } = loadingCase.parse(data);
    expect(prompts.has(execution.prompt)).toBe(false);
    prompts.add(execution.prompt);
    positives += grader.min;
    if (grader.min === 0) {
      const missingCeiling = { ...grader, max: undefined };
      expect(loadingCase.safeParse({ ...data, graders: [missingCeiling] }).success).toBe(false);
    }
  }
  expect(prompts.size).toBe(20);
  expect(positives).toBe(10);
  const task = taskCase.parse(parse(await readFile(path.join(root, "beacon/case.yaml"), "utf8")));
  expect(task.name).toBe("beacon");
  expect(task.execution.allowed_tools).toEqual([
    "Skill",
    "Read",
    "Glob",
    "Grep",
    "Bash",
    "Write",
    "Edit",
  ]);
  const living = taskCase
    .extend({
      name: z.literal("living"),
      graders: z.tuple([
        skill.extend({ arm: z.literal("with-only") }).strict(),
        fileCheck,
        fileCheck,
        fileCheck,
        fileCheck,
        fileCheck,
      ]),
    })
    .parse(parse(await readFile(path.join(root, "living/case.yaml"), "utf8")));
  expect(living.execution.allowed_tools).toEqual(task.execution.allowed_tools);
  const [, title, actor, , replay] = task.graders;
  for (const [grader, path, pass, fail] of [
    [
      title,
      "harbor/world-brief.yaml",
      "format: world-brief/1\nname: Beacon Bay\npitch: Help.",
      "name: Lantern garden",
    ],
    [
      actor,
      "harbor/world-brief.yaml",
      "A lighthouse keeper needs shelter.",
      "A gardener needs shelter.",
    ],
    [replay, "replay.log", "Quest replay passed: 17 steps", "Quest replay failed"],
  ] as const) {
    expect(grader.target.path).toBe(path);
    const pattern = new RegExp(grader.pattern, grader.flags);
    expect(pass).toMatch(pattern);
    expect(fail).not.toMatch(pattern);
  }
});
