// test-tier: 1
// test-seconds: 33
// test-claim: A look and a move's answering look read bounded blocks after undos and after a friend's moves.
// test-reason: PostgreSQL counts the joined statement under the runtime with two players.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { type Player, undoing } from "./private-world-undo-fixture.js";
import { serving } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

database.needsOwnDatabaseServer("isolates pg_stat_statements for look block counts");

it("bounds a look and the read after a move across undos and a friend's moves", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "look-cost-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const worker = bundleLocalWorker(directory);
  const pack = path.resolve(import.meta.dirname, "../../../worlds/tallowmere");
  await database.withDisposableDatabase(
    async (fixture: LocalDatabaseFixture) => {
      await database.applyMigrations(fixture.tools, fixture.environment);
      const sql = truthOf(fixture);
      await sql("CREATE EXTENSION pg_stat_statements");
      const serve = serving(fixture, worker, pack, path.join(directory, "games"));
      await serve("provision", async (world, call) => {
        const { start, go, look, command } = undoing(world, call, sql);
        const mine = await start();
        const friend: Player = (await call("play_join", { invitation: mine.invitation })).value;
        const move = (who: Player, exit: string) =>
          command(mine.scope, who, "visitor.move", { exit });
        // Only the joined read returns notices. An act also runs other authorized statements.
        const blocks = async (read: () => Promise<void>) => {
          await sql("SELECT pg_stat_statements_reset()");
          await read();
          const [calls, count]: [number, number] = JSON.parse(
            await sql(`SELECT json_build_array(sum(calls), sum(shared_blks_hit + shared_blks_read))
          FROM pg_stat_statements WHERE userid='clockgrove_runtime'::regrole
          AND query LIKE 'WITH caller(tenant)%AS notices%'`),
          );
          expect(calls).toBe(1);
          return count;
        };
        const sample = async () => {
          await sql("ANALYZE");
          // Deliver outstanding news first so each sample has the same answer.
          await look(mine);
          const looks: number[] = [];
          const acts: number[] = [];
          // As in private-world-undos, take the lightest of three to exclude cold catalogs.
          for (let n = 0; n < 3; n += 1) {
            looks.push(
              await blocks(async () => {
                expect((await look(mine)).place.id).toBe("tallowmere.square");
              }),
            );
            acts.push(
              await blocks(async () => {
                expect(await go(mine, "yard")).toMatchObject({
                  status: "committed",
                  placeId: "tallowmere.yard",
                });
              }),
            );
            await move(mine, "square");
            await look(mine);
          }
          return { look: Math.min(...looks), act: Math.min(...acts) };
        };
        // Warm the same look and post-act paths before measuring either.
        await sample();
        const before = await sample();
        const check = async () => {
          const after = await sample();
          // Same tenth for page variation as the fifty-undo journey.
          expect(after.look).toBeLessThan(before.look * 1.1);
          expect(after.act).toBeLessThan(before.act * 1.1);
        };
        for (const player of [mine, friend]) {
          for (let n = 0; n < 50; n += 1) await move(player, n % 2 ? "square" : "yard");
          if (player === mine)
            for (let n = 0; n < 50; n += 1)
              await command(mine.scope, mine, "visitor.commons", { action: { kind: "undo" } });
          await check();
        }
      });
    },
    { settings: ["shared_preload_libraries=pg_stat_statements"] },
  );
});
