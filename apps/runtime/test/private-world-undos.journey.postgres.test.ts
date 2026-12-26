// test-tier: 1
// test-seconds: 60
// test-claim: In a private Tallowmere, fifty acts taken back one at a time leave the next look as quick as before; what the pack
//  keeps stays and the player is told; a player still busy with an act taken back is free again, and what waited behind it is never done; and a world whose time runs on its own and anyone may enter refuses.
// test-reason: The work of a look is counted by the database under the whole engine.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { packWith, undoing } from "./private-world-undo-fixture.js";
import { serving } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

database.needsOwnDatabaseServer("it preloads pg_stat_statements to count what a look reads");

const inside = (space: string) => ({ is: "player-in", space });
const HUNT = {
  id: "hunt",
  name: "Find the bell",
  about: "Find the bell.",
  players: { min: 1, max: 1 },
  start: { on: "players" },
  score: {
    name: "Finds and hints",
    points: [
      {
        id: "asked at the tea house",
        worth: 1,
        when: inside("tallowmere.tea-house"),
        undo: "kept",
      },
      { id: "had tea", worth: 2, when: inside("tallowmere.tea-house") },
    ],
  },
  endings: [
    {
      id: "found",
      name: "Found",
      how: "Reach the market.",
      says: "There it is!",
      when: inside("tallowmere.market"),
      result: "win",
    },
  ],
};

/** Tallowmere, a town the size of a cave, with a hunt whose hint stays asked through an undo. */
async function town(directory: string) {
  const tallowmere = path.resolve(import.meta.dirname, "../../../worlds/tallowmere");
  return packWith(tallowmere, directory, {
    visitors: (policy) => {
      policy.games = [HUNT];
    },
  });
}

it("takes back fifty acts, keeps what the pack says, frees the busy, and refuses where time is everyone's", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "undos-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const pack = await town(directory);
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(
    async (fixture: LocalDatabaseFixture) => {
      await database.applyMigrations(fixture.tools, fixture.environment);
      const sql = truthOf(fixture);
      await sql("CREATE EXTENSION pg_stat_statements");
      const serve = serving(fixture, workerScript, pack, path.join(directory, "games"));
      await serve("provision", async (world, call) => {
        const { act, command, undo, say, go, look, start } = undoing(world, call, sql);
        const mine = await start();
        /** Statements, rows and blocks one look takes of the runtime, once nothing else runs. */
        const work = async () => {
          await look(mine);
          await new Promise((done) => setTimeout(done, 2000));
          await sql("SELECT pg_stat_statements_reset()");
          await look(mine);
          return JSON.parse(
            await sql(`SELECT json_build_array(sum(calls), sum(rows), sum(shared_blks_hit + shared_blks_read))
              FROM pg_stat_statements WHERE userid = 'clockgrove_runtime'::regrole`),
          ) as [number, number, number];
        };

        // What the pack keeps is carried across, once, and the player is told.
        await act(mine, "game-start", { game: "hunt" });
        await go(mine, "tea house");
        const score = async () =>
          (await call("shared_games", { token: mine.token })).value.playing[0].players[0].score;
        expect(await score()).toBe(3);
        expect(await undo(mine)).toMatchObject({
          placeId: "tallowmere.square",
          text: "Taken back. Kept all the same: asked at the tea house: 1 on Finds and hints.",
        });
        expect(await score()).toBe(1);
        await go(mine, "tea house");
        expect(await score()).toBe(3);
        expect(await undo(mine)).toMatchObject({ text: "Taken back.", undone: { kept: [] } });

        const [statements, rows, blocks] = await work();
        for (let n = 0; n < 50; n += 1)
          await command(mine.scope, mine, "visitor.move", { exit: n % 2 ? "square" : "yard" });
        for (let n = 0; n < 50; n += 1)
          await command(mine.scope, mine, "visitor.commons", { action: { kind: "undo" } });
        const after = await work();
        expect(after.slice(0, 2)).toEqual([statements, rows]);
        // A tenth more: the pages of the record itself, which only grows.
        expect(after[2]).toBeLessThan(blocks * 1.1);
        expect((await look(mine)).place.id).toBe("tallowmere.square");
        // One stretch for each of the first two undos, and one for the fifty in a row.
        expect(await sql("SELECT count(*) FROM clockgrove.taken_back")).toBe("3");
        expect(await score()).toBe(1);

        // Where anyone may come in, an act is taken back while time stands still, and not once it runs.
        const may = async ({ token }: { token: string }) =>
          (await call("play_look", { token })).value.may.undo;
        const still = await start("anyone");
        expect(await may(still)).toBe(true);
        await say(still, "Hello?");
        expect(await undo(still)).toMatchObject({ status: "committed" });
        // Its owner starts the town's clock, which a private world then follows.
        const { token } = (await call("shared_join")).value;
        const townsman = { token, personaId: "" };
        await say(townsman, "Good day.");
        expect(await may(townsman)).toBe(false);
        expect(await undo(townsman)).toMatchObject({ status: "refused", code: "not-private" });
        const { principalId, credential } = world.owner;
        await command(world.scope, { token: credential, personaId: principalId }, "ResumeWorld");
        const goesOn = await start("anyone");
        expect(await may(goesOn)).toBe(false);
        await say(goesOn, "Hello?");
        expect(await undo(goesOn)).toMatchObject({
          status: "refused",
          code: "world-goes-on",
          reason: expect.stringContaining("Time here runs on its own"),
        });
        const invited = await start();
        expect(await may(invited)).toBe(true);
        await say(invited, "Hello?");
        expect(await undo(invited)).toMatchObject({ status: "committed" });
        // What waits behind an act taken back is never done, and the player is free at once.
        await say(invited, "I will be in the yard.");
        const busy = await go(invited, "yard");
        const back = await go(invited, "square");
        const later = await go(invited, "tea house");
        expect([back.ahead, later.ahead]).toEqual([0, 1]);
        expect(await undo(invited)).toMatchObject({ placeId: "tallowmere.square" });
        const dropped = ({ id }: { id: string }) => ({ id, status: "refused", code: "taken-back" });
        expect((await look(invited)).acts).toMatchObject([dropped(back), dropped(later)]);
        const next = await command(invited.scope, invited, "visitor.move", { exit: "yard" });
        const at = `SELECT max(simulation_time) FROM clockgrove.events WHERE command_id = '${next}'`;
        expect(Number(await sql(at))).toBeLessThan(Number(busy.nextFreeAt));
        // Nobody stands in the new line before their next one, and nothing came of the old.
        expect(await go(invited, "square")).toMatchObject({ status: "waiting", ahead: 0 });
        expect(
          await sql(`SELECT count(*) FROM clockgrove.command_receipts
            WHERE command_id IN ('${back.id}', '${later.id}') AND status <> 'pending'`),
        ).toBe("0");
      });
    },
    { settings: ["shared_preload_libraries=pg_stat_statements"] },
  );
}, 300_000);
