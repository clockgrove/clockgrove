// test-tier: 0
// test-seconds: 8
// test-claim: A pack checks and replays living games with play time, turns and scoped negative verdicts.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { expect, it, onTestFinished } from "vitest";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../simulator/test/fixtures/visitor-world.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";

it("checks and replays the lighthouse through both engines, including losses, cutoffs and alternating play", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-pack-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  // Bundle only the published command entry. Packaging the local server isn't part of this check.
  const cli = join(cwd, "clockgrove.mjs");
  await build({
    entryPoints: [join(import.meta.dirname, "../src/clockgrove.mjs")],
    outfile: cli,
    bundle: true,
    minifyIdentifiers: true,
    platform: "node",
    format: "esm",
    define: { CLOCKGROVE_STANDALONE: "true", "console.info": "console.error" },
    banner: {
      js: 'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);',
    },
  });
  const run = (command: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [cli, "pack", command, "--pack", ".", ...args],
      { cwd, encoding: "utf8" },
    );
    expect(stderr).toBe("");
    const reply = JSON.parse(stdout);
    expect(status).toBe(reply.exitCode);
    return reply;
  };
  const check = (...args: string[]) => run("winnability", "--game", "race", ...args);
  const replay = (route: unknown) =>
    run("walkthrough", "--game", "race", "--steps", JSON.stringify(route));
  async function pack(players: number, trap = false) {
    const source = await buildVisitorWorldSource();
    const clock = "policies/clock.json";
    source.resources[clock] = encodeResource({
      ...(decodeResource(source.resources[clock]!, clock) as object),
      time: "play",
    });
    source.manifest.policies.find((p: Json) => p.path === clock).sha256 = await sha256Hex(
      source.resources[clock],
    );
    const goal = {
      id: "light",
      name: "Light",
      how: "Reach the top.",
      says: "Done.",
      result: "win",
      when: { is: "player-in", space: "beacon.tower" },
    };
    await writePack(
      cwd,
      await editVisitorPolicy(source, (policy) => ({
        ...policy,
        spaces: policy.spaces.map(({ denyEntry: _deny, ...s }) => ({
          ...s,
          exits: s.exits.filter(({ name }) =>
            ["north", "up", ...(trap ? ["east"] : [])].includes(name),
          ),
        })),
        mobility: {
          ...policy.mobility,
          archetypes: policy.mobility!.archetypes.map((a) => ({ ...a, mobility: "anchored" })),
        },
        game: { win: { kind: "moved", spaceId: "beacon.tower" } },
        actLengths: { move: 1234 },
        maximumPlayers: players,
        games: [
          {
            id: "race",
            name: "Race",
            about: "Light the lamp",
            players: { min: players, max: players },
            start: { on: players === 2 ? "players" : "world" },
            ...(players === 2 && { turns: "alternating" }),
            endings: [
              goal,
              ...(trap
                ? [
                    {
                      ...goal,
                      id: "lost",
                      result: "loss",
                      when: { is: "player-in", space: "beacon.store" },
                    },
                    {
                      ...goal,
                      id: "never",
                      when: {
                        is: "all",
                        of: [goal.when, { is: "player-in", space: "beacon.hall" }],
                      },
                    },
                  ]
                : []),
            ],
          },
        ],
      })),
    );
  }
  await pack(1);
  const north = { kind: "move", exit: "north" },
    up = { kind: "move", exit: "up" };
  const solo = [
    { ...north, player: 1 },
    { ...up, player: 1 },
  ];
  expect(run("winnability")).toMatchObject({ status: "ok", result: { walkthrough: [north, up] } });
  expect(check()).toMatchObject({
    status: "ok",
    result: { complete: true, walkthrough: solo, elapsedMs: "2468", unreachable: [] },
  });
  expect(replay(solo)).toMatchObject({
    status: "ok",
    result: { ending: "light", elapsedMs: "2468" },
  });
  const cut = check("--max-positions", "1");
  expect(cut).toMatchObject({
    status: "failed",
    result: { complete: false, stopped: "max-positions", positions: 1, walkthrough: null },
  });
  expect(cut.result).not.toHaveProperty("unreachable");
  await pack(1, true);
  expect(check()).toMatchObject({
    status: "failed",
    result: {
      complete: true,
      walkthrough: solo,
      loss: [{ player: 1, kind: "move", exit: "east" }],
      lostEnding: "lost",
      unreachable: ["never"],
    },
  });
  await pack(2);
  const together = [solo[0], { ...north, player: 2 }, solo[1]];
  expect(replay(solo)).toMatchObject({
    status: "failed",
    refusal: { message: "out-of-turn" },
    result: { index: 1 },
  });
  expect(check()).toMatchObject({
    status: "ok",
    result: { walkthrough: together, elapsedMs: "2468" },
  });
  expect(replay(together)).toMatchObject({
    status: "ok",
    result: { ending: "light", elapsedMs: "2468" },
  });
});
