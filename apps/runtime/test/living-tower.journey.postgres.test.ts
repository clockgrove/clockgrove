// test-tier: 1
// test-seconds: 11
// test-claim: A CLI-made tower starts as a private living world and two guests climb independently.
// test-reason: Provision the generated files and check private birth across the Worker and PostgreSQL.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { serving } from "./wickerfold-world.js";

it("starts independent private climbs from a generated tower", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "living-tower-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const packages = join(import.meta.dirname, "../../../packages");
  const pack = join(work, "tower");
  execFileSync(process.execPath, [
    "--import",
    join(packages, "simulator/cli/typescript-hooks.mjs"),
    join(packages, "world-toolchain/src/clockgrove.mjs"),
    "pack",
    "make",
    "--pack",
    join(packages, "simulator/test/fixtures/tower"),
    "--seed",
    "0",
    "--out",
    pack,
  ]);
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, join(work, "games"));
    await serve("provision", async (_world, call) => {
      expect(await call("start_game")).toMatchObject({
        error: true,
        value: { error: "living-only" },
      });
      const entry = { place: { id: "tower.maker.place-1" } };
      const start = async () => {
        const reply = await call("play_start");
        expect(reply).toMatchObject({
          error: false,
          value: { time: { moves: "play" }, look: entry },
        });
        return reply.value.token;
      };
      const token = await start();
      const other = await start();
      for (const floor of [2, 3, 4, 5]) {
        expect(await call("play_act", { token, action: { kind: "go", exit: "up" } })).toMatchObject(
          {
            error: false,
            value: {
              outcome: { status: "committed" },
              look: { place: { id: `tower.maker.place-${floor}` } },
            },
          },
        );
      }
      expect(await call("play_games", { token })).toMatchObject({
        error: false,
        value: { ended: [{ ending: "arrival", players: [{ result: "win" }] }] },
      });
      expect(await call("play_look", { token: other })).toMatchObject({
        error: false,
        value: { look: entry },
      });
    });
  });
});
