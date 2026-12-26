// test-tier: 1
// test-seconds: 60
// test-claim: A player takes back their last act in a private Wickerfold: every store is as it was and as in a world that
//  never saw the act, play goes on alike, the record keeps what was taken back, and a friend who acted since must agree.
//  Where time moves with play, a wait is taken back with the time it passed.
// test-reason: Undo spans the guest's tool, the place's owner, the journal and every store the database keeps of a world.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestWorlds } from "./guest-shared-world.js";
import { type Mine, undoing } from "./private-world-undo-fixture.js";
import { STILE, serving, wickerfold } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

/** Where the record stands, and what its readers and the place's owner keep for themselves: an undo moves these on. */
const MOVES_ON: Readonly<Record<string, string>> = {
  partition_states:
    "revision,covered_head_sequence,clock_policy,document_hash,state_hash,updated_at,clock_owner_generation,clock_owner_id,snapshot_attempted_at",
  rule_pass_cursors: "covered_sequence,updated_at",
  perception_cursors: "covered_sequence,updated_at",
};
const REVISION = /\["revision", \["bigint", "\d+"\]\]/gu;
/** Digests, minted IDs, the name a guest's ID gives them, the wall clock, and where in the record a thing stands. */
const MINTED =
  /membership-(?:guest-)?[0-9a-f]{16}|[a-z]+(?:id)?[_-][0-9a-f]{16,64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{64}|Guest [0-9a-f]{6}|\d{4}-\d\d-\d\dT[\d:.]+[+-]\d\d:\d\d|(?<=evision": )\d+|(?<=wick\.village:)\d+(?=:)/gu;

it("goes back to just before the act", async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "undo-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, wickerfold, path.join(directory, "games"));
    await serve("provision", async (world, call) => {
      const { act, owner, undo, say, look, start, hours } = undoing(world, call);
      const sql = truthOf(fixture);
      const stores = await sql("SELECT string_agg(store, ' ') FROM clockgrove.undo_stores()");
      /** Every row of every store an undo restores, once the world has nothing left to do. */
      const held = async ({ scope: { worldId, timelineId } }: Mine) => {
        const all = stores.split(" ").map((store) => {
          const of =
            store === "media_writings"
              ? `world_id = '${worldId}'`
              : store === "actor_process_segments"
                ? `process_id IN (SELECT process_id FROM clockgrove.actor_processes WHERE timeline_id = '${timelineId}')`
                : `timeline_id = '${timelineId}'`;
          return `SELECT '${store} ' || (to_jsonb(x) - '{${MOVES_ON[store] ?? ""}}'::text[])::text FROM clockgrove.${store} x WHERE ${of}`;
        });
        const idle = `SELECT NOT EXISTS (SELECT FROM clockgrove.consolidation_jobs
          WHERE timeline_id = '${timelineId}' AND state IN ('requested', 'manifested', 'decided'))`;
        for (let was = ""; ; ) {
          const now = await sql(all.join(" UNION ALL "));
          if (now === was && (await sql(idle)) === "t")
            return now.replace(REVISION, "").split("\n").sort();
          was = now;
          await new Promise((done) => setTimeout(done, 500));
        }
      };
      const unnamed = (rows: string[]) => rows.map((row) => row.replace(MINTED, "#")).sort();
      const [mine, fresh, ours] = await Promise.all([start(), start(), start()]);
      const water = (of: Mine) => act(of, "plot-water", { plotId: STILE, quantity: 1 });

      const lastAct = async () => {
        await Promise.all(
          [mine, fresh].map(async (of) => {
            await say(of, "Morning, Bettany.");
            await act(of, "plot-claim", { plotId: STILE });
            await water(of);
          }),
        );
        const before = await held(mine);
        // Everyone hears it and remembers it, and an hour passes.
        await say(mine, "Bettany, your quickcress is the finest on the lane.");
        await hours(mine, 1);
        expect(await held(mine)).not.toEqual(before);
        const inPlay = `clockgrove.events WHERE timeline_id = '${mine.scope.timelineId}'`;
        const head = await sql(`SELECT max(partition_sequence) FROM ${inPlay}`);
        const record = () =>
          sql(`SELECT count(*) || md5(string_agg(to_jsonb(e)::text, '' ORDER BY journal_position)) FROM clockgrove.journal_events e
            WHERE timeline_id = '${mine.scope.timelineId}' AND partition_sequence <= ${head}`);
        const written = await record();

        expect(await undo(mine)).toMatchObject({
          status: "committed",
          text: "Taken back.",
          undone: { acts: 1, players: [mine.personaId], kept: [] },
        });
        expect(await held(mine)).toEqual(before);
        expect(unnamed(before)).toEqual(unnamed(await held(fresh)));

        // The record is as it was, and its owner reads what was taken back, marked so. Newest first:
        expect(await record()).toBe(written);
        const { events } = await owner("journal", { schemaVersion: 1, ...mine.scope });
        const { takenBack, commandId } = events.find(({ type }: any) => type === "VisitorSpeech");
        expect(takenBack).toBe(true);
        const kept = events.filter((event: any) => !event.takenBack);
        expect(kept.slice(0, 2).map(({ type }: any) => type)).toEqual([
          "ClockPolicyChanged",
          "visitor.commons",
        ]);
        expect(await owner("why", { version: 1, ...mine.scope, commandId })).toMatchObject({
          receiptStatus: "committed",
          takenBack: true,
        });

        // Play goes on as in the world that never saw it.
        await Promise.all(
          [mine, fresh].map(async (of) => {
            await water(of);
            await hours(of, 1);
          }),
        );
        expect(unnamed(await held(mine))).toEqual(unnamed(await held(fresh)));
      };

      const friends = async () => {
        const friend = (await call("enter_world", { invitation: ours.invitation })).value;
        await say(ours, "Shall we?");
        await say(friend, "Let us.");
        const asked = await undo(ours);
        expect(asked).toMatchObject({
          status: "refused",
          code: "agreement-needed",
          waiting: [friend.personaId],
        });
        const { undoId } = asked;
        expect((await look(friend)).undo).toMatchObject({ undoId, needsYou: true });
        expect((await look(ours)).undo).toMatchObject({ undoId, needsYou: false });
        // Neither time, nor asking again, nor their next act is a yes.
        await hours(ours, 1);
        await say(friend, "The can is heavy today.");
        expect(await undo(ours)).toEqual(asked);
        expect(await act(friend, "undo-agree", { undoId: "another" })).toMatchObject({
          code: "no-such-undo",
        });
        expect(await act(friend, "undo-decline", { undoId })).toMatchObject({
          code: "undo-declined",
        });
        expect((await look(friend)).undo).toBeUndefined();
        const again = await undo(ours);
        expect(again).toMatchObject({ code: "agreement-needed" });
        expect(await act(friend, "undo-agree", { undoId: again.undoId })).toMatchObject({
          status: "committed",
          undone: { acts: 3, players: [ours.personaId, friend.personaId].sort() },
        });
        expect((await look(ours)).undo).toBeUndefined();
      };
      await Promise.all([lastAct(), friends()]);
    });
  });
}, 300_000);

it("gives back the time a wait passed, where time moves with play", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call, fixture } = await start("undo", true, undefined, { time: "play" });
  // Anyone may come in, but time does not go on by itself here.
  const { token, world } = (await call("start_world", { entry: "anyone" })).value;
  /** What came of an act, asked again while the world still lives through its time. */
  const outcome = async (tool: string, args: object) => {
    let { outcome } = (await call(tool, { token, ...args })).value;
    while (outcome.status === "pending")
      ({ outcome } = (await call("shared_retry", { token, retry: outcome.retry })).value);
    return outcome;
  };
  const clock = async () =>
    JSON.parse(
      await truthOf(fixture as never)(`SELECT json_build_array(simulation_time::text, clock_policy)
        FROM clockgrove.partition_states WHERE world_id = '${world.worldId}'`),
    ) as [string, unknown];
  /** The clock without its version, which only grows, and when it was written. */
  const stands = ([time, policy]: [string, unknown]) => {
    const {
      version: _,
      wallAnchor: __,
      ...rest
    } = decodeCanonicalNode(policy) as object as {
      readonly version: bigint;
      readonly wallAnchor: bigint;
    };
    return { time, ...rest };
  };
  const gone = await outcome("shared_go", { exit: "north" });
  expect(gone).toMatchObject({ status: "committed" });
  const before = await clock();
  const nap = { minutes: 5, key: "nap" };
  const waited = await outcome("shared_sleep", nap);
  expect(Number((await clock())[0]) - Number(before[0])).toBe(5 * 60_000);

  expect(await outcome("shared_commons", { kind: "undo" })).toMatchObject({
    status: "committed",
    undone: { acts: 1 },
  });
  expect(stands(await clock())).toEqual(stands(before));
  // The same wait sent again is answered from the record, and passes no time.
  expect((await outcome("shared_sleep", nap)).simulationTime).toBe(waited.simulationTime);
  expect(stands(await clock())).toEqual(stands(before));
  // The next act goes on from there.
  await outcome("shared_go", { exit: "south" });
  expect(Number((await clock())[0]) - Number(before[0])).toBe(60_000);
}, 120_000);
