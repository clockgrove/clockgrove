// test-tier: 1
// test-seconds: 40
// test-claim: The text guide compiles into a private world won through guest play.
// test-reason: Provision the generated files and check private birth across the Worker and PostgreSQL.
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { serving } from "./wickerfold-world.js";

it("wins the text guide through private play", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "living-text-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const packages = join(import.meta.dirname, "../../../packages");
  const pack = join(work, "post");
  const guide = await readFile(
    join(packages, "create-clockgrove/plugin/skills/make-a-world/references/text.md"),
    "utf8",
  );
  const brief = join(work, "draft.json");
  await writeFile(brief, guide.split("```json")[1]!.split("```")[0]!);
  execFileSync(process.execPath, [
    "--import",
    join(packages, "simulator/cli/typescript-hooks.mjs"),
    join(packages, "world-toolchain/src/clockgrove.mjs"),
    "pack",
    "from-text",
    "--brief",
    brief,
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
      const start = await call("play_start", { entry: "one" });
      expect(start).toMatchObject({
        error: false,
        value: { time: { moves: "play" }, look: { place: { id: "post.quay" } } },
      });
      const { token } = start.value;
      expect(await call("play_act", { token, action: { kind: "go", exit: "east" } })).toMatchObject(
        {
          error: false,
          value: { outcome: { status: "committed" }, look: { place: { id: "post.pier" } } },
        },
      );
      expect(await call("play_games", { token })).toMatchObject({
        error: false,
        value: { ended: [{ ending: "landed", players: [{ result: "win", score: 2 }] }] },
      });
    });
  });
});
