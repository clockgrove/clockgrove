// test-tier: 1
// test-seconds: 40
// test-claim: Typed acts read bounded visitor history for a returning player and a newcomer. Undo hides prior words and questions.
// test-reason: Count shared blocks in the Worker's actual PostgreSQL statement.
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { assert, expect, it } from "vitest";
import { wordHistorySql } from "../../../packages/persistence/src/postgres-referee.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestWorlds, journalOf, startWorld } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";
import { HAWTHORN, STILE, wickerfold } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

database.needsOwnDatabaseServer("preload auto_explain and pg_stat_statements for typed words");

interface Plan {
  Output?: string[];
  Plans?: Plan[];
  "Actual Loops": number;
  "Shared Hit Blocks": number;
  "Shared Read Blocks": number;
}

// The caller now also admits the account and prepares the place. Count the whole
// history subplan (including its children), independently of those other reads.
function histories(plan: Plan): Plan[] {
  if (
    plan.Output?.some((field) =>
      /jsonb_build_object\('warning'.*'previous'.*'question'/u.test(field),
    )
  )
    return [plan];
  return plan.Plans?.flatMap(histories) ?? [];
}

// Copy one other visitor's real speech, dispatch and ruling. Leave a gap for live appends.
const busy = `SET session_replication_role = replica;
CREATE TEMP TABLE sample AS
 SELECT r, d, e FROM clockgrove.command_receipts r
 JOIN clockgrove.authority_decisions d USING (tenant_id, command_id)
 JOIN clockgrove.journal_events e ON e.command_id IN (r.command_id,r.command_id||':act')
 WHERE d.inputs ? 'referee' AND e.event_type='VisitorSpeech'
 ORDER BY e.partition_sequence LIMIT 1;
CREATE TEMP TABLE copies AS SELECT i, 'other-'||i AS id FROM generate_series(10001,20000) i;
INSERT INTO clockgrove.authority_decisions
 SELECT copy.* FROM sample,copies,LATERAL jsonb_populate_record(d,jsonb_build_object('command_id',id,'authority_decision_id',id)) copy;
INSERT INTO clockgrove.player_attempt_words SELECT (d).tenant_id,(d).world_id,(d).timeline_id,(d).inputs->>'principalId',id,'Other speech' FROM sample,copies;
INSERT INTO clockgrove.command_receipts
 SELECT copy.* FROM sample,copies,LATERAL jsonb_populate_record(r,jsonb_build_object('command_id',id,'authority_decision_id',id,
 'committed_at',clock_timestamp())) copy;
INSERT INTO clockgrove.journal_events OVERRIDING SYSTEM VALUE
 SELECT copy.* FROM sample,copies,LATERAL jsonb_populate_record(e,jsonb_build_object('command_id',id,'event_id',id,
 'journal_position',i,'partition_sequence',i,'stream_sequence',i)) copy;
RESET session_replication_role;`;

it("bounds word history reads regardless of other visitors' acts", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "words-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(
    async (fixture: LocalDatabaseFixture) => {
      await database.applyMigrations(fixture.tools, fixture.environment);
      const sql = truthOf(fixture);
      const words = "Good evening everyone!";
      const { call, close } = await startWorld(work, worker, true, undefined, {
        database: { fixture, mode: "provision", manualReactions: true },
        time: "play",
        refereeScript: { [words]: act("say") },
      });

      try {
        await sql("CREATE EXTENSION pg_stat_statements");
        await sql("ALTER ROLE clockgrove_runtime SET auto_explain.log_min_duration=0");
        const log = join(work, "plans.json");
        const joinPlayer = async () => (await call("play_join")).value.token;
        const say = async (token: string) =>
          expect((await call("play_act", { token, words })).value.outcome).toMatchObject({
            status: "committed",
          });
        await say(await joinPlayer());
        const regular = await joinPlayer();
        await say(regular);
        const measure = async (token: string) => {
          await sql("SELECT pg_stat_statements_reset()");
          const offset = (await stat(log)).size;
          await say(token);
          const calls = Number(
            await sql(`SELECT sum(calls) FROM pg_stat_statements
            WHERE userid='clockgrove_runtime'::regrole AND query LIKE '%AS word_history%'`),
          );
          expect(calls).toBe(1);
          // The collector can still be flushing a JSON record when the act returns.
          let plans: Plan[] = [];
          await expect
            .poll(async () => {
              const chunk = await text(createReadStream(log, { start: offset }));
              plans = chunk
                .split("\n")
                .slice(0, -1)
                .filter((line) => line.includes("AS word_history"))
                .flatMap((line) => {
                  const { message } = JSON.parse(line);
                  return histories(JSON.parse(message.split("plan:")[1]).Plan);
                });
              return plans;
            })
            .toHaveLength(1);
          const [history] = plans;
          assert.isDefined(history);
          return [
            history["Actual Loops"],
            history["Shared Hit Blocks"] + history["Shared Read Blocks"],
          ] as const;
        };
        const reads = async () => {
          await sql("ANALYZE");
          // Repeat across the switch to cached plans. Each first act needs a fresh visitor.
          const samples = [];
          for (let n = 0; n < 3; n++)
            samples.push(await measure(regular), await measure(await joinPlayer()));
          return samples;
        };
        const young = await reads();
        await sql(busy);
        expect(
          Number(
            await sql(
              "SELECT count(*) FROM clockgrove.journal_events WHERE event_type='VisitorSpeech'",
            ),
          ),
        ).toBeGreaterThan(10000);
        const old = await reads();
        process.stdout.write(JSON.stringify({ young, old }) + "\n");
        // Keep the original route budget. Allow room for index height and catalog variation, far below a scan of 10,000 rows.
        for (const [loops, blocks] of [...young, ...old]) {
          expect(loops).toBe(1);
          expect(blocks).toBeGreaterThan(0);
          expect(blocks).toBeLessThan(1200);
        }
      } finally {
        await close();
      }
    },
    {
      settings: [
        "shared_preload_libraries=pg_stat_statements,auto_explain",
        "logging_collector=on",
        "log_destination=jsonlog",
        `log_directory=${work}`,
        "log_filename=plans.log",
        "auto_explain.log_analyze=on",
        "auto_explain.log_verbose=on",
        "auto_explain.log_buffers=on",
        "auto_explain.log_timing=off",
        "auto_explain.log_format=json",
      ],
    },
  );
});

it("preserves the visitor boundary and forgets both a question and an act on undo", async ({
  onTestFinished,
}) => {
  const said = "Good evening everyone!";
  const ask = "Claim the bed.";
  const garden = await (await guestWorlds(onTestFinished))("undo", true, wickerfold, {
    time: "play",
    policy: { livingOnly: true },
    refereeScript: {
      [said]: act("say"),
      [ask]: [
        { kind: "which" },
        act("plot-claim", { plotId: STILE }),
        act("plot-claim", { plotId: HAWTHORN }),
        { kind: "none" },
      ],
    },
  });
  const { call } = garden;
  const { token, invitation } = (await call("play_start")).value;
  expect((await call("play_join", { invitation })).value.token).toBeTruthy();
  const play = async (words: string) => (await call("play_act", { token, words })).value.outcome;
  expect(await play(said)).toMatchObject({ status: "committed" });
  expect((await play(ask)).reason).toContain("Which do you mean");
  const { read } = journalOf(garden);
  const [r] =
    await read(`SELECT tenant_id,target_address,referee_dispatch,attribution,routed_space_id
               FROM clockgrove.command_receipts WHERE referee_dispatch IS NOT NULL ORDER BY committed_at DESC LIMIT 1`);
  assert.isDefined(r);
  // Supply the same head and parameter positions as the route, changing only the caller.
  const history = async (as: string) =>
    (
      await read(
        `SELECT (${wordHistorySql}) AS history
         FROM (SELECT $5::text AS partition_id,$6::text,$7::text,$8::text) head`,
        [
          r.tenant_id,
          r.target_address.worldId,
          r.target_address.timelineId,
          r.routed_space_id,
          r.referee_dispatch.route.partitionId,
          null,
          null,
          null,
          r.attribution.worldMembershipId,
          r.attribution.personaId,
          null,
        ],
        as,
      )
    )[0]!.history;
  const own = () => history(r.attribution.principalId);
  expect(await own()).toMatchObject({ previous: { words: said }, question: { words: ask } });
  const [outsider] = await read(
    "SELECT principal_id FROM clockgrove.journal_events WHERE event_type='VisitorTransition' AND principal_id<>$1 LIMIT 1",
    [r.attribution.principalId],
  );

  expect(await history(outsider!.principal_id)).toMatchObject({ previous: null, question: null });
  expect((await call("play_undo", { token })).value.outcome.status).toBe("committed");
  expect(await own()).toMatchObject({
    previous: { act: { kind: "undone" }, words: null },
    question: null,
  });
});
