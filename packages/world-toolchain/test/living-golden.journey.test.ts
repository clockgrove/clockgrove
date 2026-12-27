// test-tier: 1
// test-seconds: 25
// test-claim: A two-player living win replays private-word-free acts through MCP and winnability, and identifies changed state.
// test-reason: Installed CLI starts a real Worker and PostgreSQL for each replay.
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { caveFixture } from "../../simulator/test/cave-fixture.js";
import { writePack } from "../../simulator/test/fixtures/winnability.js";
import { installRuntime } from "./installed-runtime.js";

it("replays a shared win with each visitor's own acts and identifies drift", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "shared-win-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["node_modules/.bin/clockgrove", ...args], {
      ...options,
      env: { ...options.env, PATH: postgres + ":" + process.env.PATH, XDG_STATE_HOME: cwd },
    });
  const cave = await caveFixture();
  await writePack(join(cwd, "cave"), cave);
  const stone = { id: "cave.stone", name: "singing stone", description: "stone" };
  const hut = { place: { name: "hut" }, things: [{ id: "cave.key", name: "key" }] };
  const mouth = { place: { name: "mouth" }, things: [stone] };
  const act = (player: number, action: object, look: object) => ({
    name: "play_act",
    player,
    input: { action, token: "private-token" },
    answer: { outcome: { status: "committed" }, look },
  });
  const calls = [
    ...[2, 1].map((player) => ({
      name: "play_join",
      player,
      answer: { look: hut, token: "private-" + player },
    })),
    act(2, { kind: "say", text: "private-speech" }, hut),
    act(1, { kind: "examine", target: "cave.key" }, hut),
    act(2, { kind: "go", exit: "mouth" }, mouth),
    act(
      2,
      { kind: "carry", act: "pickup", thingId: stone.id },
      { place: mouth.place, inventory: [stone.id] },
    ),
    act(2, { kind: "go", exit: "hut" }, { ...hut, inventory: [stone.id] }),
    act(2, { kind: "carry", act: "drop", thingId: stone.id }, hut),
    {
      name: "play_games",
      player: 1,
      answer: {
        ended: [
          {
            game: { id: "stone" },
            gameId: "private-game",
            players: [
              { score: 1, result: "win" },
              { you: true, score: 1, result: "win" },
            ],
          },
        ],
      },
    },
  ];
  await writeFile(
    join(cwd, "win.json"),
    JSON.stringify({
      pack: { id: cave.manifest.id, version: cave.manifest.version },
      won: true,
      calls,
      cost: 42,
      model: "private-model",
    }),
  );
  await run("world", "playtest", "save", "--pack", "cave", "--record", "win.json");
  const file = join(cwd, "cave/playtest-goldens/win.json");
  const text = await readFile(file, "utf8");
  expect(text).not.toMatch(/private-|cost|token|model/u);
  const golden = JSON.parse(text);
  expect(
    golden.steps.map(({ player, action }: { player: number; action: object }) => [player, action]),
  ).toEqual([
    [1, { kind: "say" }],
    [2, { kind: "examine", target: { name: "key" } }],
    [1, { kind: "move", exit: "mouth" }],
    [1, { kind: "pickup", objectId: { name: "singing stone", description: "stone" } }],
    [1, { kind: "move", exit: "hut" }],
    [1, { kind: "drop", objectId: { name: "singing stone", description: "stone", carried: true } }],
  ]);
  const replay = () => run("world", "playtest", "replay", "--pack", "cave");

  const result = await run(
    "pack",
    "winnability",
    "--pack",
    "cave",
    "--game",
    "stone",
    "--steps",
    JSON.stringify(golden.steps),
  );
  expect(JSON.parse(result.stdout).result).toMatchObject({ ending: "home", steps: 6 });
  golden.steps[1].state.place = "harbor";
  await writeFile(join(cwd, "cave/playtest-goldens/drift.json"), JSON.stringify(golden));
  await expect(replay()).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringMatching(
      /step 2 \(examine\): place expected harbor, got hut[\s\S]*win: passed, 6 steps/u,
    ),
  });
});
