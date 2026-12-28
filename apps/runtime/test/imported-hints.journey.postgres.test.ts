// test-tier: 1
// test-seconds: 20
// test-claim: A search win becomes playable hints only when ordinary skill results still win.
// test-reason: Run the author CLI, provision the resulting pack and follow the hints through the Worker and PostgreSQL.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { privateLighthouseSource } from "../../../packages/simulator/test/fixtures/private-lighthouse.js";
import { swingTest } from "../../../packages/simulator/test/fixtures/skill-test.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { guestWorlds } from "./guest-shared-world.js";

it("exports a search win as hints only when ordinary skill wins", async ({ onTestFinished }) => {
  const pack = await mkdtemp(join(tmpdir(), "fair-route-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const packages = join(import.meta.dirname, "../../../packages");
  function run(command: string, ...args: string[]) {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        "--import",
        join(packages, "simulator/cli/typescript-hooks.mjs"),
        join(packages, "world-toolchain/src/clockgrove.mjs"),
        "pack",
        command,
        "--pack",
        pack,
        "--game",
        "climb",
        ...args,
      ],
      { encoding: "utf8" },
    );
    expect(stderr).toBe("");
    const reply = JSON.parse(stdout);
    expect(status).toBe(reply.exitCode);
    return reply;
  }
  async function write(fair: boolean, walkthroughHints?: object) {
    const tried = (result: string) => ({ is: "tried", test: "climb", result });
    await writePack(
      pack,
      await editVisitorPolicy(await privateLighthouseSource(), (policy) => ({
        ...policy,
        livingOnly: true,
        sharedGuests: true,
        maximumPlayers: 1,
        spaces: policy.spaces.map(({ denyEntry: _, ...space }) => ({
          ...space,
          exits: space.exits.filter((e) => ["north", "up"].includes(e.name)),
        })),
        mobility: {
          ...policy.mobility,
          archetypes: policy.mobility!.archetypes.map((a) => ({ ...a, mobility: "anchored" })),
        },
        games: [
          {
            id: "climb",
            name: "Climb",
            about: "Find a way.",
            players: { min: 1, max: 1 },
            start: { on: "players" },
            tests: [
              {
                ...swingTest,
                id: "climb",
                act: { kind: "moved", spaceId: "beacon.tower" },
                poor: { happens: true, words: "Nearly." },
              },
            ],
            score: {
              name: "Points",
              points: [
                { id: "other", worth: 1, when: { is: "player-in", space: "beacon.store" } },
                {
                  id: "top",
                  worth: 1,
                  when: fair ? { is: "any", of: [tried("good"), tried("fair")] } : tried("good"),
                },
              ],
            },
            endings: [
              {
                id: "summit",
                name: "Top",
                how: "Climb.",
                says: "Done.",
                result: "win",
                when: { is: "score", atLeast: 1 },
              },
              {
                id: "miss",
                name: "Miss",
                how: "Slip.",
                says: "Oh.",
                result: "loss",
                when: { is: "player-in", space: "beacon.tower" },
              },
            ],
            ...(walkthroughHints && { walkthroughHints }),
          },
        ],
      })),
    );
  }
  await write(false);
  const route = run("winnability").result.walkthrough;
  expect(route).toEqual([
    { player: 1, kind: "move", exit: "north" },
    { player: 1, kind: "move", exit: "up", result: "good" },
  ]);
  const exportHints = () => run("walkthrough", "--steps", JSON.stringify(route), "--hints", "fair");
  const refused = exportHints();
  expect(refused).toMatchObject({ refusal: { code: "NOT_WON" }, result: { ending: "miss" } });
  expect(refused.result).not.toHaveProperty("walkthroughHints");
  await write(true);
  const checked = exportHints();
  expect(checked).toMatchObject({ status: "ok", result: { ending: "summit" } });
  expect(checked.result.walkthroughHints.route).toHaveLength(2);
  await write(true, checked.result.walkthroughHints);
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("climb", true, pack, { modelsOff: true });
  const { token } = (await call("play_join")).value;
  expect(
    (await call("play_act", { token, action: { kind: "game-start", game: "climb" } })).value
      .outcome,
  ).toMatchObject({ status: "committed" });
  for (const exit of ["north", "up"]) {
    const reply = await call("play_hint", { token, level: "answer" });
    expect(reply.value.hint?.text, reply.text).toBe(`Go through the “${exit}” exit.`);
    expect((await call("shared_go", { token, exit })).value.outcome).toMatchObject({
      status: "committed",
    });
  }
  expect((await call("play_games", { token })).value.ended).toMatchObject([
    { ending: "summit", players: [{ result: "win" }] },
  ]);
});
