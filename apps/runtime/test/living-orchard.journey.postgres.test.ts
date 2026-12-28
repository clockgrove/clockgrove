// test-tier: 1
// test-seconds: 8.2
// test-claim: Orchard's original eight moves win four distinct points in a private living world.
// test-reason: Private birth, guest commands and the ending cross the Worker and PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { serving } from "./wickerfold-world.js";

it("wins Orchard with the original eight moves in a private world", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "living-orchard-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(import.meta.dirname, "../../../packages/simulator/test/fixtures/orchard");
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, join(work, "games"));
    await serve("provision", async (_world, call) => {
      expect(await call("start_game")).toMatchObject({
        error: true,
        value: { error: "living-only" },
      });
      const start = await call("play_start");
      expect(start).toMatchObject({
        error: false,
        value: { time: { moves: "play" }, look: { place: { id: "orchard.gate" } } },
      });
      const { token } = start.value;
      const exits = ["east", "east", "south", "west", "west", "south", "east", "east"];
      const rooms = ["lane", "hives", "press", "green", "well", "pond", "shed", "cellar"];
      for (const [index, exit] of exits.entries()) {
        const reply = await call("play_act", { token, action: { kind: "go", exit } });
        expect(reply, exit).toMatchObject({
          error: false,
          value: {
            outcome: { status: "committed" },
            look: { place: { id: "orchard." + rooms[index] } },
          },
        });
      }
      expect(await call("play_games", { token })).toMatchObject({
        error: false,
        value: { ended: [{ ending: "tour", players: [{ result: "win", score: 4 }] }] },
      });
    });
  });
});
