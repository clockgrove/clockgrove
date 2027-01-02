// test-tier: 1
// test-seconds: 75
// test-claim: A two-player living win replays private-word-free acts through MCP and winnability, and identifies changed state.
// test-reason: Installed CLI starts a real Worker and PostgreSQL for each replay.
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { caveFixture } from "../../simulator/test/cave-fixture.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { installRuntime } from "./installed-runtime.js";

it("replays a shared win with each visitor's own acts and identifies drift", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "shared-win-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["node_modules/.bin/clockgrove", ...args], {
      ...options,
      // A replay starts a world and plays every golden: about 30 s on a CI runner.
      timeout: 120_000,
      env: { ...options.env, PATH: postgres + ":" + process.env.PATH, XDG_STATE_HOME: cwd },
    });
  const cave = await caveFixture();
  const stone = { id: "cave.stone", name: "singing stone", description: "stone" };
  const twin = { ...stone, id: "cave.lantern" };
  await editVisitorPolicy(cave, (policy) => ({
    ...policy,
    entities: policy.entities.map((entity) => (entity.id === twin.id ? twin : entity)),
    games: policy.games?.map((game) => ({
      ...game,
      players: { ...game.players, roles: ["warden", "world-guest"] },
      turns: {
        acts: ["take", "drop"],
        pieces: ["cave.key"],
        leaveOnExit: false,
        phases: [{ id: "return", rule: "free" }],
      },
    })),
  }));
  await writePack(join(cwd, "cave"), cave);
  const hut = { place: { name: "hut" }, things: [twin, { id: "cave.key", name: "key" }] };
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
      answer: {
        look: { ...hut, people: player === 1 ? [{ id: "private-person-2", name: "guest" }] : [] },
        personaId: "private-person-" + player,
        token: "private-" + player,
      },
    })),
    act(1, { kind: "whisper", personId: "private-person-2", text: "private-speech" }, hut),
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
  const streams = [[], []] as string[][];
  const callOrder = calls.map((call) => {
    const events = streams[call.player - 1]!;
    const index = events.length / 2;
    const input = "input" in call ? call.input : {};
    events.push(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: String(index), name: "mcp__world__" + call.name, input },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: String(index),
              content: JSON.stringify(call.answer),
            },
          ],
        },
      }),
    );
    return [call.player, index];
  });
  for (const [index, events] of streams.entries())
    await writeFile(join(cwd, `player-${index + 1}.jsonl`), events.join("\n"));
  await writeFile(
    join(cwd, "win.json"),
    JSON.stringify({
      pack: { id: cave.manifest.id, version: cave.manifest.version },
      won: true,
      mode: "shared",
      players: [{ player: 1 }, { player: 2 }],
      callOrder,
      cost: 42,
      model: "private-model",
    }),
  );
  await run("world", "playtest", "save", "--pack", "cave", "--record", "win.json");
  const file = join(cwd, "cave/playtest-goldens/win.json");
  const text = await readFile(file, "utf8");
  expect(text).not.toMatch(/private-|cost|token|model/u);
  const golden = JSON.parse(text);
  expect(golden.steps[0].town).toBe(true);
  expect(
    golden.steps.map(({ player, action }: { player: number; action: object }) => [player, action]),
  ).toEqual([
    [2, { kind: "whisper", personId: { player: 1 } }],
    [2, { kind: "examine", target: { name: "key" } }],
    [1, { kind: "move", exit: "mouth" }],
    [1, { kind: "pickup", objectId: { name: "singing stone", description: "stone" } }],
    [1, { kind: "move", exit: "hut" }],
    [1, { kind: "drop", objectId: { name: "singing stone", description: "stone", carried: true } }],
  ]);
  const replay = () => run("world", "playtest", "replay", "--pack", "cave");

  async function verifyGuestWin(command: string, steps: unknown[]) {
    const result = await run(
      "pack",
      command,
      "--pack",
      "cave",
      "--game",
      "stone",
      "--steps",
      JSON.stringify(steps),
    ).catch((error) => {
      throw new Error(error.stdout, { cause: error });
    });
    expect(JSON.parse(result.stdout).result).toMatchObject({
      ending: "home",
      steps: 6,
      guests: true,
      roles: ["world-member", "world-guest"],
      eligible: ["warden", "world-guest"],
    });
  }
  // The same acts in a private world require the same guest role.
  await writeFile(
    join(cwd, "private.json"),
    JSON.stringify({
      pack: golden.pack,
      won: true,
      calls: [{ ...calls[0], name: "play_start" }, ...calls.slice(1)],
    }),
  );
  await run("world", "playtest", "save", "--pack", "cave", "--record", "private.json");
  const privateWin = JSON.parse(
    await readFile(join(cwd, "cave/playtest-goldens/private.json"), "utf8"),
  );
  expect(privateWin.steps[0].town).toBeUndefined();
  for (const destination of ["invitation", "worldId", "worldName"]) {
    const file = `${destination}.json`;
    const first = { ...calls[0], input: { [destination]: "private-destination" } };
    await writeFile(
      join(cwd, file),
      JSON.stringify({ pack: golden.pack, won: true, calls: [first, ...calls.slice(1)] }),
    );
    await run("world", "playtest", "save", "--pack", "cave", "--record", file);
    const path = join(cwd, "cave/playtest-goldens", file);
    expect(JSON.parse(await readFile(path, "utf8")), destination).toEqual(privateWin);
    // Replay the identical private route once.
    await rm(path);
  }
  const { state } = privateWin.steps[1];
  const drifted = privateWin.steps.with(1, {
    ...privateWin.steps[1],
    state: { ...state, place: "harbor" },
  });
  await writeFile(
    join(cwd, "cave/playtest-goldens/drift.json"),
    JSON.stringify({ ...privateWin, steps: drifted }),
  );
  // Each command starts a world of its own, so the three run side by side.
  await Promise.all([
    verifyGuestWin("winnability", golden.steps),
    verifyGuestWin("walkthrough", privateWin.steps),
    expect(replay()).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringMatching(
        /step 2 \(examine\): place expected harbor, got hut[\s\S]*private: passed, 6 steps[\s\S]*win: passed, 6 steps/u,
      ),
    }),
  ]);
});
