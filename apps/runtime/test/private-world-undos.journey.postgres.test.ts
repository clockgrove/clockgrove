// test-tier: 1
// test-seconds: 45
// test-claim: In a private Tallowmere, fifty acts taken back one at a time leave the next look as quick as before; what the pack
//  keeps stays and the player is told; a look says an act may be taken back exactly when it is, and only to its player; a player still busy with an act taken back is free again, and what waited behind it is never done; and a world whose time runs on its own and anyone may enter refuses.
// test-reason: The work of a look is counted by the database under the whole engine.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  exportReplayBundle,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  rebuildWorldGraph,
  verifyReplayBundle,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlJournalRangeSource,
  PostgreSqlObjectHistoryReader,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldGraphStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { type Mine, packWith, undoing } from "./private-world-undo-fixture.js";
import { serving } from "./wickerfold-world.js";
import { truthOf, withClient } from "./world-fixture.js";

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

/** The readers that go through a place's record page by page, in a world with much of it taken back. */
async function readers(fixture: LocalDatabaseFixture, at: Mine["scope"]) {
  const sql = truthOf(fixture);
  const [partitionId = "", head = ""] = (
    await sql(`SELECT partition_id || ' ' || head_sequence FROM clockgrove.partition_states
      JOIN clockgrove.timeline_partitions USING (tenant_id, timeline_id, partition_id)
      WHERE timeline_id = '${at.timelineId}'`)
  ).split(" ");
  const scope = {
    tenantId: decodeOpaqueId(at.tenantId, "TenantId"),
    worldId: decodeOpaqueId(at.worldId, "WorldId"),
    timelineId: decodeOpaqueId(at.timelineId, "TimelineId"),
    partitionId: decodeOpaqueId(partitionId, "PartitionId"),
  };
  const authorization = {
    tenantId: scope.tenantId,
    principalId: decodeOpaqueId(`system:world:${at.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
  };
  await withClient(fixture.environment, async (client) => {
    const events = new PostgreSqlJournalRangeSource(client, authorization);
    const birth = new PostgreSqlWorldProvisioningStore(client);
    // A bundle leaves out what was taken back, says where, and replays to the same state.
    const { bytes, manifest } = await exportReplayBundle(authorization, scope, {
      snapshots: new PostgreSqlSnapshotStore(client),
      events,
      birth,
    });
    expect(manifest.sections.eventCount).toBeLessThan(Number(head));
    expect(await verifyReplayBundle(bytes, { decodeResource })).toMatchObject({
      finalStateHash: manifest.expected.finalStateHash,
      coveredPartitionSequence: BigInt(head),
    });
    // The graph is built to the head, past every stretch.
    const built = await rebuildWorldGraph(
      authorization,
      { ...scope, partitions: [{ partitionId: scope.partitionId }] },
      {
        events: new JournalRangeReader(events, JOURNAL_EVENT_REGISTRY),
        birth,
        decodeResource,
        store: new PostgreSqlWorldGraphStore(client),
      },
    );
    expect(built.cursor).toEqual({ [partitionId]: `${BigInt(head) + 1n}` });
    // A preview reads what it has from this world as this world marks it.
    const branch = { ...scope, timelineId: decodeOpaqueId("branch:later", "TimelineId") };
    const history = new PostgreSqlObjectHistoryReader(client, {
      partitionId: scope.partitionId,
      parentTimelineId: scope.timelineId,
      coveredPartitionSequence: BigInt(head),
    });
    const { events: page, takenBack } = await history.read(
      authorization,
      branch,
      BigInt(head) + 1n,
    );
    expect(takenBack.size).toBeGreaterThan(0);
    expect(page.filter((event) => !takenBack.has(event)).map(({ type }) => type)).toEqual(
      expect.arrayContaining(["ClockPolicyChanged", "visitor.commons"]),
    );
    expect(await history.readRange(authorization, branch, 1n, BigInt(head))).toHaveLength(
      manifest.sections.eventCount,
    );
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
        /**
         * Statements, rows and blocks one look takes of the runtime, once nothing else runs, and the blocks
         * of its statement that reads the place. The lightest of three: a connection that hasn't answered a
         * look yet also reads the catalogs.
         */
        const work = async () => {
          // The same statistics each time, or a plan that changes in between counts as growth.
          await sql("ANALYZE");
          await look(mine);
          await new Promise((done) => setTimeout(done, 2000));
          const looks: [number, number, number, number][] = [];
          for (let n = 0; n < 3; n += 1) {
            await sql("SELECT pg_stat_statements_reset()");
            await look(mine);
            looks.push(
              JSON.parse(
                await sql(`SELECT json_build_array(sum(calls), sum(rows), sum(shared_blks_hit + shared_blks_read),
                    sum(shared_blks_hit + shared_blks_read) FILTER (WHERE query LIKE 'WITH caller(tenant)%'))
                  FROM pg_stat_statements WHERE userid = 'clockgrove_runtime'::regrole`),
              ),
            );
          }
          return looks.reduce((least, next) => (next[2] < least[2] ? next : least));
        };

        // What the pack keeps is carried across, once, and the player is told.
        await act(mine, "game-start", { game: "hunt" });
        await go(mine, "tea house");
        const score = async () =>
          (await call("play_games", { token: mine.token })).value.playing[0].players[0].score;
        expect(await score()).toBe(3);
        expect(await undo(mine)).toMatchObject({
          placeId: "tallowmere.square",
          text: "Taken back. Kept all the same: 1 on Finds and hints.",
        });
        expect(await score()).toBe(1);
        await go(mine, "tea house");
        expect(await score()).toBe(3);
        expect(await undo(mine)).toMatchObject({ text: "Taken back.", undone: { kept: [] } });
        // So is what was kept of a game that goes back whole: they have it in the next one they start.
        expect(await undo(mine)).toMatchObject({
          text: "Taken back. Kept all the same: 1 on Finds and hints.",
        });
        expect((await call("play_games", { token: mine.token })).value.playing).toEqual([]);
        await act(mine, "game-start", { game: "hunt" });
        expect(await score()).toBe(1);
        // Ids that look like the parts of one Talk make two moves no single act.
        const talk = `guest-talk:${"a".repeat(64)}`;
        for (const [part, exit] of [
          ["said", "yard"],
          ["answer-0", "square"],
        ] as const)
          await command(mine.scope, mine, "visitor.move", { exit }, "committed", `${talk}:${part}`);
        expect(await undo(mine)).toMatchObject({ placeId: "tallowmere.yard", undone: { acts: 1 } });
        expect(await undo(mine)).toMatchObject({ placeId: "tallowmere.square" });

        const [statements, rows, blocks, place] = await work();
        for (let n = 0; n < 50; n += 1)
          await command(mine.scope, mine, "visitor.move", { exit: n % 2 ? "square" : "yard" });
        for (let n = 0; n < 50; n += 1)
          await command(mine.scope, mine, "visitor.commons", { action: { kind: "undo" } });
        const after = await work();
        expect(after.slice(0, 2)).toEqual([statements, rows]);
        // A tenth more: the pages of the record itself, which only grows.
        expect(after[2]).toBeLessThan(blocks * 1.1);
        expect((await look(mine)).place.id).toBe("tallowmere.square");
        // One stretch for the undos back to the first game, one for the two moves, and one for the fifty.
        expect(await sql("SELECT count(*) FROM clockgrove.taken_back")).toBe("3");
        await readers(fixture, mine.scope);
        expect(await score()).toBe(1);
        // Nor does reading the place take longer the more a player has moved since they came.
        for (let n = 0; n < 150; n += 1)
          await command(mine.scope, mine, "visitor.move", { exit: n % 2 ? "square" : "yard" });
        const stayed = (await work())[3];
        expect(stayed).toBeLessThan(place * 1.1);

        // Where anyone may come in, an act is taken back while time stands still, and not once it runs.
        /** `may.undo` is true exactly when the undo is done: `code` is the refusal where it is not. */
        const tryUndo = async (who: { token: string; personaId: string }, code?: string) => {
          const { may } = (await call("play_look", { token: who.token })).value;
          const outcome = await undo(who);
          expect([may.undo, outcome.code]).toEqual([code === undefined, code]);
          return outcome;
        };
        const still = await start("anyone");
        await tryUndo(still, "nothing-to-undo");
        await say(still, "Hello?");
        await tryUndo(still);
        await tryUndo(still, "nothing-to-undo");
        // Opening a preview leaves the act available.
        await say(still, "Once more.");
        await sql(`SET session_replication_role = replica; INSERT INTO clockgrove.fork_manifests
          SELECT tenant_id, world_id, timeline_id, 'branch:held', 'held', 'trusted:fork:held', 1, '{}', repeat('0', 64),
            0, pg_current_snapshot(), '[]', 'private_cognition', principal_id, 'held'
          FROM clockgrove.undo_points WHERE world_id = '${still.scope.worldId}' AND NOT entry`);
        await tryUndo(still);
        // Its owner starts the town's clock, which a private world then follows.
        const { token } = (await call("play_join")).value;
        const townsman = { token, personaId: "" };
        await say(townsman, "Good day.");
        await tryUndo(townsman, "not-private");
        const { principalId, credential } = world.owner;
        await command(world.scope, { token: credential, personaId: principalId }, "ResumeWorld");
        const goesOn = await start("anyone");
        await say(goesOn, "Hello?");
        expect((await tryUndo(goesOn, "world-goes-on")).reason).toContain(
          "Time here runs on its own",
        );
        const invited = await start();
        await say(invited, "Hello?");

        // The database tells a member about their own act, and anyone else nothing.
        const [tenant, principal] = (
          await sql(`SELECT concat_ws(' ', tenant_id, principal_id) FROM clockgrove.undo_points
            WHERE world_id = '${invited.scope.worldId}' AND NOT entry`)
        ).split(" ") as [string, string];
        const [stranger] = (
          await sql(`SELECT principal_id FROM clockgrove.undo_points
            WHERE world_id = '${still.scope.worldId}' AND NOT entry`)
        ).split(" ") as [string];
        const { worldId, timelineId } = invited.scope;
        const told = async (as: string, by: string, of: string | undefined, first = "") =>
          (
            await sql(`BEGIN; ${first}; SET LOCAL app.tenant_id = '${as}'; SET LOCAL app.principal_id = '${by}';
              SET LOCAL ROLE clockgrove_runtime; SELECT clockgrove.may_undo('${of}', '${timelineId}', true); ROLLBACK`)
          ).match(/^[tf]$/mu)?.[0];
        const revoked = `SET LOCAL session_replication_role = replica; UPDATE clockgrove.world_memberships
          SET revoked_at = committed_at WHERE world_id = '${worldId}'`;
        expect(await told(tenant, principal, worldId)).toBe("t");
        expect([
          await told(tenant, stranger, worldId),
          await told(tenant, "", worldId),
          await told("another-tenant", principal, worldId),
          await told(tenant, principal, still.scope.worldId),
          await told(tenant, principal, worldId, revoked),
        ]).toEqual(["f", "f", "f", "f", "f"]);
        await tryUndo(invited);
        // What they had sent before the act that is taken back still waits.
        const patient = await start();
        await go(patient, "yard");
        const sent = await go(patient, "square");
        const waits = [{ id: sent.id, status: "waiting" }];
        expect(await say(patient, "On my way.")).toMatchObject({ status: "committed" });
        expect((await look(patient)).acts).toMatchObject(waits);
        expect(await undo(patient)).toMatchObject({ undone: { acts: 1 } });
        expect((await look(patient)).acts).toMatchObject(waits);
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
