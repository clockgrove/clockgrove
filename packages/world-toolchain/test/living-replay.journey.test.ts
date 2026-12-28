// test-tier: 0
// test-seconds: 16
// test-claim: Living replay checks a no-change ruling and reports the step and both sides of drift.
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { writePrivateLighthouse } from "../../simulator/test/fixtures/private-lighthouse.js";
import { installRuntime } from "./installed-runtime.js";

it("checks a free act, its ruling, operands, observer and intermediate score on replay", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-replay-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  await writePrivateLighthouse(join(cwd, "tower"), "gallery");
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const run = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ["node_modules/.bin/clockgrove", "world", "playtest", ...args],
      {
        ...options,
        env: {
          ...options.env,
          PATH: `${postgres}:${process.env.PATH}`,
          XDG_STATE_HOME: cwd,
          VERCEL_AI_GATEWAY_API_KEY: "",
        },
      },
    );
  const words = "Turn the desk to gold with the hammer.";
  const input = { words, toolId: "beacon.hammer", targetId: "beacon.desk" };
  const look = {
    place: { name: "Lighthouse hall" },
    things: [
      { id: input.toolId, name: "Hammer" },
      { id: input.targetId, name: "Desk" },
    ],
  };
  const gameScore = { id: "instance", game: "climb", score: 0 };
  const calls = [
    { name: "play_start", answer: { look } },
    {
      name: "play_act",
      input,
      answer: { look, gameScore, outcome: { status: "committed", ruling: { changed: false } } },
    },
    {
      name: "play_act",
      input: { action: { kind: "go", exit: "north" } },
      answer: {
        look: { place: { name: "Chart gallery" } },
        gameScore: { ...gameScore, score: 1, result: "win" },
        outcome: { status: "committed" },
      },
    },
  ];
  await writeFile(join(cwd, "win.json"), JSON.stringify({ won: true, calls }));
  await run("save", "--pack", "tower", "--record", "win.json", "--wording", "1=" + words);
  const folder = join(cwd, "tower/playtest-goldens");
  const { steps } = JSON.parse(await readFile(join(folder, "win.json"), "utf8"));
  expect(steps[0]).toMatchObject({
    action: { kind: "words", text: words, toolId: { name: "Hammer" }, targetId: { name: "Desk" } },
    changed: false,
  });
  const drift = (name: string, change: object) =>
    writeFile(
      join(folder, name + ".json"),
      JSON.stringify({ steps: [{ ...steps[0], ...change }] }),
    );
  await drift("thing", { action: { ...steps[0].action, toolId: { name: "Anvil" } } });
  await drift("player", { action: { ...steps[0].action, targetId: { player: 2 } } });
  await drift("missing", { game: "absent" });
  await drift("score", { state: { ...steps[0].state, score: 2 } });
  await drift("effect", { changed: true });
  await writeFile(join(cwd, "answers.json"), JSON.stringify({ [words]: { kind: "none" } }));
  const result = await run(
    "replay",
    "--pack",
    "tower",
    "--live",
    "--repeats",
    "1",
    "--referee-script",
    "answers.json",
  ).catch((error) => error);
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("win: passed, 1 of 1 repeats matched");
  for (const difference of [
    'expected one match for "Anvil", got 0',
    "expected player 2, got no player",
    "expected one matching game absent, got 0",
    "score expected 2, got 0",
    "ruling.changed expected true, got false",
  ])
    expect(result.stdout).toContain("failed at step 1 (words): " + difference);
});
