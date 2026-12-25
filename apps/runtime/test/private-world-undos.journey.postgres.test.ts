// test-tier: 1
// test-seconds: 60
// test-claim: In a private Tallowmere, fifty acts taken back one at a time leave the next look as quick as before; what the pack
//  keeps stays and the player is told; and a world whose time runs on its own and anyone may enter refuses.
// test-reason: The work of a look is counted by the database under the whole engine.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { localWorldSource } from "../local/world-pack.js";
import { poster } from "./guest-shared-world.js";
import { type Player, type Scope, undoing } from "./private-world-undo-fixture.js";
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
  const pack = path.join(directory, "pack");
  await cp(path.resolve(import.meta.dirname, "../../../worlds/tallowmere"), pack, {
    recursive: true,
  });
  const read = async (name: string) =>
    decodeResource(await readFile(path.join(pack, name)), name) as any;
  const write = async (name: string, value: unknown) => {
    const bytes = encodeResource(value);
    await writeFile(path.join(pack, name), bytes);
    return sha256Hex(bytes);
  };
  const policy = await read("resources/policies/visitors.json");
  const manifest = await read("manifest.json");
  policy.games = [HUNT];
  manifest.policies.find(({ id }: { id: string }) => id.endsWith("visitors")).sha256 = await write(
    "resources/policies/visitors.json",
    policy,
  );
  await write("manifest.json", manifest);
  await write("manifest.json", (await localWorldSource(pack, "undo")).manifest);
  return pack;
}

it("takes back fifty acts, keeps what the pack says, and refuses where time is everyone's", async ({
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
        const { act, undo, say, go, look, start } = undoing(world, call);
        const mine = await start();
        /** One command over HTTP with nothing read around it; answers the outcome the world recorded. */
        const command = async (scope: Scope, who: Player, type: string, action?: object) => {
          const { spaceId: _space, ...target } = scope as typeof world.scope;
          const commandId = crypto.randomUUID();
          const [epoch = "", membership] = (
            await sql(`SELECT concat_ws(' ', min(routing_epoch), (SELECT min(membership_id) FROM clockgrove.world_memberships
                WHERE world_id = '${target.worldId}' AND persona_id = '${who.personaId}'))
              FROM clockgrove.timeline_partitions WHERE world_id = '${target.worldId}'`)
          ).split(" ");
          const response = await poster(world.origin)(
            "/v1/runtime/commands",
            {
              ...{ schemaVersion: 1, ...scope, routingEpoch: epoch, authorityEpoch: epoch },
              command: encodeCanonicalNode({
                schemaVersion: 1,
                commandId,
                type,
                target: { version: 1, ...target, kind: "world", id: target.worldId },
                expected: {},
                issuedAt: new Date().toISOString(),
                context: { version: 1, correlationId: commandId, requestId: commandId },
                attribution: {
                  effectiveActorId: who.personaId,
                  causalRootActionId: commandId,
                  ...(membership && { personaId: who.personaId, worldMembershipId: membership }),
                },
                payload: { schemaVersion: 1, ...action },
              }),
            },
            who.token,
          );
          const body = await response.text();
          expect([response.status, body]).toEqual([200, expect.stringContaining("committed")]);
        };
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
        const still = await start("anyone");
        await say(still, "Hello?");
        expect(await undo(still)).toMatchObject({ status: "committed" });
        // Its owner starts the town's clock, which a private world then follows.
        const { token } = (await call("shared_join")).value;
        const townsman = { token, personaId: "" };
        await say(townsman, "Good day.");
        expect(await undo(townsman)).toMatchObject({ status: "refused", code: "not-private" });
        const { principalId, credential } = world.owner;
        await command(world.scope, { token: credential, personaId: principalId }, "ResumeWorld");
        const goesOn = await start("anyone");
        await say(goesOn, "Hello?");
        expect(await undo(goesOn)).toMatchObject({
          status: "refused",
          code: "world-goes-on",
          reason: expect.stringContaining("Time here runs on its own"),
        });
        const invited = await start();
        await say(invited, "Hello?");
        expect(await undo(invited)).toMatchObject({ status: "committed" });
      });
    },
    { settings: ["shared_preload_libraries=pg_stat_statements"] },
  );
}, 300_000);
