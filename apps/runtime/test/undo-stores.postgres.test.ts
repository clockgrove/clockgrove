// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 15
// test-claim: Every table that holds something of a world declares its undo treatment in db/undo, those that go back are the ones the
//  database restores, and no rule on them stands in an undo's way. An erasure ends undo from the moment it is due, and takes what
//  undo set aside of the erased thing, and no more. News that was taken back is not told, and a signal stays charged only once
//  a post of it was delivered, registered address or none. A preview starts from the rules in play, and a prompt read before
//  an undo is read again. A turn is part of the words it answers only as the record shows. An undo runs nothing of its
//  caller's as the schema's owner, drops what anyone sent after the act, and counts what went outside the world since.
//  A turn it takes back does nothing more in a conversation its player had archived, which is not opened again, also when both
//  are asked for at once, and which nobody else learns of. Its thread is freed whatever other threads are called.
//  An act, a turn, an activation write, a conversation's title and state and an undo each wait for the world's lock before they lock a place, so that
//  none waits in a circle with another.
//  A hundred acts are kept to go back through, however many rounds were settled or players came between them.
//  Sealed edits appended after their decisions replace one target without trimming public acts.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { ConversationParticipant } from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import {
  fenceSessionLife,
  PostgreSqlActivations,
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlConversationStore,
  PostgreSqlWorldCommandJournal,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, truthOf, withClient } from "./world-fixture.js";
import { NATIVE_ARTIFACT_KEYRING } from "./world-owner/native-harness.js";

it("names what an undo does with every store of a world", async () => {
  const directory = path.resolve(import.meta.dirname, "../../../db/undo");
  const listed = new Set<string>();
  const back: string[] = [];
  for (const file of (await readdir(directory)).sort()) {
    if (!file.endsWith(".json")) continue;
    const name = path.basename(file, ".json");
    const declaration = JSON.parse(await readFile(path.join(directory, file), "utf8"));
    expect(declaration, name).toMatchObject({
      kind: expect.stringMatching(/^(goes back|follows|stays)$/u),
      reason: expect.stringMatching(/\S/u),
    });
    listed.add(name);
    if (declaration.kind === "goes back") back.push(name);
  }
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    const names = async (query: string) =>
      (
        await truthOf(fixture)(`SELECT string_agg(name, ' ' ORDER BY name) FROM (${query}) q`)
      ).split(" ");
    const restored = await names("SELECT store AS name FROM clockgrove.undo_stores()");
    const held =
      await names(`SELECT DISTINCT table_name::text AS name FROM information_schema.columns
      JOIN information_schema.tables USING (table_schema, table_name)
      WHERE table_schema IN ('clockgrove', 'clockgrove_birth') AND table_type = 'BASE TABLE' AND column_name IN
        ('world_id', 'timeline_id', 'session_id', 'process_id', 'snapshot_id', 'consolidation_id')`);
    expect(held.filter((name) => !listed.has(name))).toEqual([]);
    expect(back.sort()).toEqual(restored);
    expect(
      await names(`SELECT coalesce(string_agg(tgrelid::regclass || '.' || tgname, ' '), 'none') AS name FROM pg_trigger
        WHERE tgrelid IN (SELECT ('clockgrove.' || store)::regclass FROM clockgrove.undo_stores())
          AND NOT tgisinternal AND tgtype & 28 <> 0 AND pg_get_triggerdef(oid) NOT LIKE '%NOT clockgrove.taking_back()%'
          -- One takes a player's wording with the act an undo removes, one indexes what a resident
          -- perceived. Neither refuses anything.
          AND tgname NOT IN ('forget_attempt_words', 'resident_episode')`),
    ).toEqual(["none"]);

    await database.applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
    const sql = truthOf(fixture);
    const A = "'tenant-a', 'world-a'";
    const images = () =>
      sql("SELECT count(*) FROM clockgrove.undo_images WHERE timeline_id = 'timeline-a'");
    expect(await images()).not.toBe("0");
    await sql(`INSERT INTO clockgrove.media_gone (tenant_id, world_id, item_id, principal_id)
      VALUES (${A}, 'photo', 'principal-a')`);
    expect(await images()).toBe("0");

    // Of the photo: words on it, a character's sight of it, what they made of that, and what a run then wrote.
    const seen = { participants: ["brought.photo"] };
    const episode = { episodeId: "episode-1", sourceEventId: "seen" };
    // The diary's second version was written twice: once before, and again by the run that saw the photo.
    const diary = (version: number, change_set_id: string, at: string) => ({
      ...{ document_id: "diary", version, change_set_id, content: `- ${change_set_id}` },
      created_at: `2026-01-0${at}T00:00:00Z`,
    });
    const aside: [string, object, number?][] = [
      ["media_writings", { object_id: "brought.photo", words: "gone" }],
      ["cognitive_events", { event_id: "seen", event_type: "ActorPerceived", payload: seen }],
      ["cognitive_events", { event_id: "kept", event_type: "EpisodeRecorded", payload: episode }],
      ["consolidation_jobs", { result: { source: "episode-1" } }],
      ["rule_firings", { trigger: "perceived:seen:1" }],
      ["document_change_sets", { change_set_id: "read", run_id: "run-1" }],
      ["document_change_sets", { change_set_id: "after", run_id: "run-2" }],
    ];
    // The run's line goes from every version of its stretch that has it, and what it took the place of is back.
    // A later version somebody wrote anew has nothing of it.
    const versions: [string, object, number?][] = [
      ["actor_document_versions", diary(2, "read", "4"), 1],
      ["actor_document_versions", { ...diary(3, "after", "5"), content: "- read\n- after" }, 1],
      ["actor_document_versions", diary(4, "anew", "6"), 1],
      // One undo took this back, and a later one the version it had replaced.
      ["actor_document_versions", { ...diary(2, "read", "2"), document_id: "letter" }, 0],
    ];
    const others: [string, object, number?][] = [
      ["media_writings", { object_id: "brought.letter", words: "stays" }],
      ["cognitive_events", { event_id: "other", event_type: "ActorPerceived", payload: {} }],
      ["consolidation_jobs", { result: { source: "episode-2" } }],
      ["actor_document_versions", diary(1, "before", "1"), 1],
      ["actor_document_versions", diary(2, "first", "2"), 0],
      ["actor_document_versions", { ...diary(1, "before", "1"), document_id: "letter" }, 1],
    ];
    await sql(`DELETE FROM clockgrove.taken_back_rows WHERE timeline_id = 'timeline-a';
      INSERT INTO clockgrove.taken_back_rows (tenant_id, world_id, timeline_id, store, held, line, taken_back_at)
        SELECT ${A}, 'timeline-a', one ->> 0, one -> 1, coalesce((one ->> 2)::integer, 0),
               CASE one ->> 2 WHEN '1' THEN '2026-01-07Z' ELSE '2026-01-03Z' END::timestamptz
          FROM jsonb_array_elements('${JSON.stringify([...aside, ...versions, ...others])}') AS one`);
    // What the run noted was read by another, whose prompt is erased too. One that read the other second version is left.
    const read = (run: string, at: string, source: string, sourceId: string, version: number) =>
      sql(`SET session_replication_role = replica;
        INSERT INTO clockgrove.context_manifests (tenant_id, world_id, timeline_id, run_id, session_id, space_id, actor_id,
            input_message_id, input_revision, token_budget, tokens_used, manifest_hash, created_at, entries)
          VALUES (${A}, 'timeline-a', '${run}', '${run}', 'space-a', 'keeper', '${run}', 0, 1, 0, repeat('0', 64), '2026-01-0${at}Z',
            '${JSON.stringify([{ decision: "included", source, sourceId, version }])}')`);
    await read("run-1", "4", "episode", "episode-1", 1);
    await read("reader", "6", "document", "diary", 2);
    await read("earlier-reader", "2", "document", "diary", 2);
    expect(
      await sql("SELECT clockgrove.runs_recalling('tenant-a', 'world-a', ARRAY['episode-1'])"),
    ).toBe("{run-1,reader}");
    await sql(`INSERT INTO clockgrove.media_forgettings (tenant_id, world_id, object_id)
        VALUES (${A}, 'brought.photo');
      INSERT INTO clockgrove.media_forgotten_runs (tenant_id, world_id, run_id, object_id, marked_at)
        VALUES (${A}, 'run-1', 'brought.photo', statement_timestamp())`);
    const left = await sql(`SELECT json_agg(json_build_array(store, held) ORDER BY entry_id)
      FROM clockgrove.taken_back_rows WHERE timeline_id = 'timeline-a'`);
    // A change set says who wrote and when, not what.
    const cleaned = ["- before", "- before\n- after", "- anew", "- before"];
    expect(JSON.parse(left)).toMatchObject(
      [
        ...aside.filter(([store]) => store === "document_change_sets"),
        ...versions.map(([store, held], n) => [store, { ...held, content: cleaned[n] }]),
        ...others,
      ].map((row) => row.slice(0, 2)),
    );

    // The second event is taken back. Every post of one signal of it failed, and an address registered since was never
    // owed it; another signal was delivered.
    const news = (...events: string[]) =>
      JSON.stringify(
        Object.fromEntries(events.map((eventId, n) => [n ? "letter" : "friend", { eventId }])),
      );
    const [first, second] = ["event-a-public", "event-a-private"] as const;
    const [unsent, sent] = ["principal-a", "principal-a2"] as const;
    const member = (who: string) => `${A}, 'timeline-a', '${who}'`;
    const as = (who: string, call: string) =>
      sql(
        `SET app.tenant_id = 'tenant-a'; SET app.principal_id = '${who}'; SELECT clockgrove.${call}`,
      );
    for (const who of [unsent, sent])
      await sql(`INSERT INTO clockgrove.member_news (tenant_id, world_id, timeline_id, principal_id, version, agreement)
          VALUES (${member(who)}, 1, '{"on": true, "limit": 9, "kinds": ["friend", "letter"]}');
        INSERT INTO clockgrove.member_news_places (tenant_id, world_id, timeline_id, principal_id, space_id, looked_through, acted_at, leased_until)
          VALUES (${member(who)}, 'space-a', 2, '2020-01-01', 'infinity');
        INSERT INTO clockgrove.member_news_signals (tenant_id, world_id, timeline_id, principal_id, event_id, version, decision, space_id, told, delivered_at)
          VALUES (${member(who)}, 'signal', 1, '{"status": "approved"}', 'space-a', '${news(...(who === sent ? [second] : [first, second]))}',
            ${who === sent ? "statement_timestamp()" : "NULL"});
        INSERT INTO clockgrove.member_news_addresses (tenant_id, world_id, timeline_id, principal_id, space_id, address, subscription_id, sealed, signal_id, attempt_at)
          SELECT ${member(who)}, 'space-a', repeat(n::text, 64), n::text, '', signal, CASE WHEN signal IS NOT NULL THEN statement_timestamp() END
            FROM (VALUES (1, ${who === sent ? "'signal'" : "NULL"}), (2, NULL)) AS own(n, signal)`);
    // Where the last address is gone the place is too, and signals nobody was sent: one of the event taken back, one not.
    await sql(`INSERT INTO clockgrove.member_news_signals (tenant_id, world_id, timeline_id, principal_id, event_id, version, decision, space_id, told)
        SELECT ${member(sent)}, told, 1, '{"status": "approved"}', 'space-gone', jsonb_build_object('friend', jsonb_build_object('eventId', told))
          FROM unnest(ARRAY['${first}', '${second}']) AS told`);
    // A rule is turned off by the second event: a preview made now starts with it off, and one made after the undo doesn't.
    const controls = () =>
      sql(`SET session_replication_role = replica; BEGIN;
        SET LOCAL app.tenant_id = 'tenant-a'; SET LOCAL app.principal_id = 'system:world:world-a';
        UPDATE clockgrove.journal_events SET event_type = 'RuleControlChanged', payload = '{"ruleId": "rule", "enabled": false}'
          WHERE event_id = '${second}';
        SELECT clockgrove.fork_barrier(${A}, 'timeline-a', '{}') #> '{cut,ruleBaseline,controls}'; ROLLBACK`);
    expect(await controls()).toContain('[{"ruleId": "rule", "enabled": false}]');
    await sql(`INSERT INTO clockgrove.taken_back (tenant_id, world_id, timeline_id, partition_id, after_sequence, through_sequence)
        VALUES (${A}, 'timeline-a', 'partition-a', 1, 2);
      SELECT clockgrove.reconcile_news(${A}, 'timeline-a')`);
    expect(await controls()).toContain("[]");
    // What a sweep that was under way had found comes too late.
    for (const who of [unsent, sent]) {
      await as(
        who,
        `keep_member_news_signal(${A}, 'timeline-a', 'space-a', 'late', 1, '{"status": "approved"}',
        '${news(second)}', statement_timestamp(), 1)`,
      );
      await as(
        who,
        `member_news_looked(${A}, 'timeline-a', 'space-a', 2, '${news(second)}', NULL)`,
      );
    }
    const told =
      await sql(`SELECT json_object_agg(p.principal_id, json_build_array(p.waiting, p.looked_through,
        (SELECT json_agg(s.event_id ORDER BY s.event_id) FROM clockgrove.member_news_signals s WHERE s.principal_id = p.principal_id),
        (SELECT count(a.signal_id) FROM clockgrove.member_news_addresses a WHERE a.principal_id = p.principal_id)))
      FROM clockgrove.member_news_places p`);
    expect(JSON.parse(told)).toEqual({
      [unsent]: [JSON.parse(news(first)), 0, null, 0],
      [sent]: [{}, 2, [first, "signal"], 0],
    });

    // A turn's context read before an undo is read again: what went back may be in it, and no run would say so.
    const outdated = (then: string) =>
      sql(`SET app.tenant_id = 'tenant-a'; SET app.principal_id = 'principal-a';
        SET app.privacy_ceiling = '{"version": 1, "allowedCategories": ["conversation"]}';
        BEGIN; CREATE TEMP TABLE seen AS SELECT clockgrove.prompt_epoch(${A}) AS epoch; ${then};
        SELECT 'outdated ' || clockgrove.prompt_outdated(${A}, epoch, 'none') FROM seen; ROLLBACK`);
    expect(await outdated("SELECT 1")).toContain("outdated false");
    expect(
      await outdated(
        "UPDATE clockgrove.undo_lines SET line = line + 1 WHERE timeline_id = 'timeline-a'",
      ),
    ).toContain("outdated true");
  });
}, 60_000);

it("groups a turn only with the words it answers, and undoes with nothing of its caller's", async () => {
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    await database.applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
    const sql = truthOf(fixture);
    const at = "'tenant-a', 'world-a', 'timeline-a'";
    const points = "clockgrove.undo_points WHERE timeline_id = 'timeline-a'";
    // Rows go in without what they refer to, and still make their points.
    await sql(`DELETE FROM ${points};
      ALTER TABLE clockgrove.authority_decisions ENABLE ALWAYS TRIGGER authority_decisions_undo_point;
      ALTER TABLE clockgrove.conversation_turn_fibers ENABLE ALWAYS TRIGGER conversation_turn_fibers_undo_point`);
    const bare = (query: string) => sql(`SET session_replication_role = replica; ${query}`);
    const talk = (n: number) => `guest-talk:${String(n).repeat(64)}`;
    const said = (n: number, type: string, to: string, who = "principal-a") =>
      bare(`INSERT INTO clockgrove.command_receipts (tenant_id, command_id, request_hash, command_bytes, target_address, status,
            provenance, attribution, action_id, correlation_id, expected, authority_decision_id, committed_at)
          VALUES ('tenant-a', '${talk(n)}:said', '', convert_to('[["payload",["record",[["actorId",["string","${to}"]]]]],["type",["string","${type}"]]]', 'UTF8'),
            '{}', 'committed', 'attributed', '{"causalRootActionId": ""}', '', '', '{}', 'said-${n}', statement_timestamp());
        INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id,
            action_id, attribution, inputs)
          VALUES ('tenant-a', 'said-${n}', '${talk(n)}:said', 'allow', 'world-a', 'timeline-a', '', '{"personaId": "persona-a"}',
            '{"principalId": "${who}"}')`);
    const turn = (n: number, session = "aloud") =>
      bare(`INSERT INTO clockgrove.channel_bindings (tenant_id, world_id, timeline_id, principal_id, session_id, channel, thread_id)
          VALUES (${at}, 'principal-a', '${session}', 'default', '${session === "aloud" ? "aloud:keeper" : session}') ON CONFLICT DO NOTHING;
        INSERT INTO clockgrove.conversation_turn_fibers (tenant_id, session_id, message_id, world_id, timeline_id, actor_id,
            principal_id, persona_id, input_artifact_id, phase, outcome_code)
          VALUES ('tenant-a', '${session}', '${talk(n)}', 'world-a', 'timeline-a', 'keeper', 'principal-a', 'persona-a', '', 'cancelled', 'fixture')`);
    await said(1, "visitor.say", "keeper");
    await turn(1);
    // A second turn under the id, words that were a move, words to another, someone else's words, another thread.
    await turn(1, "again");
    await said(2, "visitor.move", "keeper");
    await turn(2);
    await said(3, "visitor.say", "baker");
    await turn(3);
    await said(4, "visitor.say", "keeper", "principal-a2");
    await turn(4);
    await said(5, "visitor.say", "keeper");
    await turn(5, "elsewhere");
    const acts = await sql(`SELECT string_agg(command_id, ' ' ORDER BY point_id) FROM ${points}`);
    expect(acts.replace(/guest-talk:(.)\1{63}/gu, "$1").split(" ")).toEqual([
      ...["1:said", "again/1", "2:said", "aloud/2", "3:said", "aloud/3"],
      ...["4:said", "aloud/4", "5:said", "elsewhere/5"],
    ]);

    // Before the act: a move that waits, an effect asked for and one done. Since: another's move, though they did
    // nothing else, that first effect sent, and news delivered.
    const waiting = (id: string, who: string) =>
      sql(`INSERT INTO clockgrove.waiting_acts (tenant_id, world_id, timeline_id, space_id, command_id, principal_id,
            persona_id, act, takes, request_hash, request)
          VALUES (${at}, 'space-a', '${id}', '${who}', 'persona-a', 'move', 1, repeat('a', 64), '[]')`);
    const attempt = (id: string) =>
      bare(`INSERT INTO clockgrove.effect_attempts (tenant_id, world_id, timeline_id, effect_id, attempt_id)
        VALUES (${at}, '${id}', '${id}')`);
    const delivered = (id: string) =>
      bare(`INSERT INTO clockgrove.member_news_signals (tenant_id, world_id, timeline_id, principal_id, event_id, version, decision, delivered_at)
        VALUES (${at}, 'principal-a2', '${id}', 1, '{"status": "approved"}', statement_timestamp())`);
    await bare(`DELETE FROM ${points}; DELETE FROM clockgrove.waiting_acts;
      INSERT INTO clockgrove.effect_intents (tenant_id, world_id, timeline_id, space_id, effect_id, idempotency_key, actor_id,
          principal_id, call_id, capability_id, grant_id, policy_version, arguments_hash, reserved_microusd, disposition)
        SELECT ${at}, 'space-a', id, id, 'keeper', 'principal-a', id, 'read', 'grant', 'policy', repeat('a', 64), 1, 'started'
          FROM unnest(ARRAY['done', 'reserved', 'never']) AS id`);
    // What a character read of a guide in a Talk, and rule firings that wait for their commands.
    const read = (id: string) =>
      bare(`INSERT INTO clockgrove.artifact_references SELECT (jsonb_populate_record(a, '{"artifact_id": "${id}"}')).*
          FROM clockgrove.artifact_references a WHERE tenant_id = 'tenant-a' LIMIT 1`).then(() =>
        sql(`INSERT INTO clockgrove.field_guide_operations VALUES ('tenant-a', 'reading', '${id}', '${id}', '{}', 'principal-a', '${id}', '{}', '', '{}',
          '{"grantEventId": "${id}", "sequence": 1}')`),
      );
    const firing = (n: string) =>
      bare(`INSERT INTO clockgrove.rule_firings (tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id, rule_version,
            trigger_command_id, simulation_time, depth, trigger, evidence, intent, command_id, disposition, principal_id)
          VALUES (${at}, 'partition-a', 'rule-firing:${n.repeat(64)}', 'rule', 1, 'command-a', 1, 1, '{}', '{"evaluation": "{}"}', '{}',
            'trusted:rule:${n.repeat(64)}', 'pending', 'system:world:world-a')`);
    const refused = (n: string) =>
      bare(`INSERT INTO clockgrove.command_receipts (tenant_id, command_id, request_hash, command_bytes, target_address, status,
            provenance, attribution, action_id, correlation_id, expected, authority_decision_id, committed_at)
          VALUES ('tenant-a', 'trusted:rule:${n.repeat(64)}', '', '', '{}', 'rejected', 'attributed', '{"causalRootActionId": ""}', '', '', '{}', '${n}', statement_timestamp())`);
    await bare(`INSERT INTO clockgrove.conversation_sessions (tenant_id, world_id, timeline_id, partition_id, space_id, session_id, actor_id, voice_mode)
      VALUES (${at}, 'partition-a', 'space-a', 'reading', 'keeper', 'cognitive')`);
    await read("read-before");
    for (const n of ["a", "b"]) await firing(n);
    await refused("a");
    await attempt("done");
    await delivered("told-before");
    await waiting("before", "principal-a2");
    const thing = "clockgrove.partition_state_rows WHERE timeline_id = 'timeline-a'";
    const was = await sql(`SELECT value FROM ${thing}`);
    const plan = (actor: string, ...ids: string[]) =>
      sql(`INSERT INTO clockgrove.actor_activation_policies (tenant_id, world_id, timeline_id, space_id, actor_id, principal_id, configurations)
        VALUES (${at}, 'space-a', '${actor}', 'principal-a',
          '${JSON.stringify(ids.map((id) => ({ id, kind: "scheduled_intention", origin: "actor" })))}')`);
    await plan("keeper", "kept", "cancelled");
    // An act before it: a turn still being answered, in a conversation archived meanwhile. So is one with no turn.
    await sql(`INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
        SELECT 'tenant-a', s, 'principal-a', 'persona-a' FROM unnest(ARRAY['shelved', 'quiet']) AS s;
      INSERT INTO clockgrove.conversation_sessions (tenant_id, world_id, timeline_id, partition_id, space_id, session_id, actor_id, voice_mode)
        SELECT ${at}, 'partition-a', 'space-a', s, 'keeper', 'cognitive' FROM unnest(ARRAY['shelved', 'quiet']) AS s`);
    await bare(`INSERT INTO clockgrove.conversation_turn_fibers (tenant_id, session_id, message_id, world_id, timeline_id,
        actor_id, principal_id, persona_id, input_artifact_id)
      VALUES ('tenant-a', 'shelved', 'late', 'world-a', 'timeline-a', 'keeper', 'principal-a', 'persona-a', '')`);
    await sql(
      "UPDATE clockgrove.conversation_sessions SET state = 'archived' WHERE session_id IN ('shelved', 'quiet')",
    );
    await sql(`INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, persona_id, command_id, entry, xid, seen)
      VALUES (${at}, 'principal-a', 'persona-a', 'act', false, pg_current_xact_id(), pg_current_snapshot())`);
    await sql(
      "UPDATE clockgrove.partition_state_rows SET value = '[1]' WHERE timeline_id = 'timeline-a'",
    );
    await read("read-since");
    await refused("b");
    await attempt("reserved");
    await delivered("told-since");
    await waiting("since", "principal-a2");
    await sql(`INSERT INTO clockgrove.media_shelf
      (tenant_id,world_id,kind,key,dispatch,origin_world,budget_world,state,ceiling,spent,frame,personas,things,place,light,scene)
      VALUES ('tenant-a','world-a','painting','before-undo',gen_random_uuid(),'world-a','world-a','kept',10,8,'picture','{}','{}','door','daylight','{}')`);
    const opened = {
      ...{ tenantId: "tenant-a", timelineId: "timeline-a", commandId: "undo" },
      route: { partitionId: "partition-a" },
    };
    // The caller's own tables stand where an undo once made one, and before the catalog's.
    const answer = await sql(`SET ROLE clockgrove_runtime;
      CREATE FUNCTION pg_temp.caught() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN RAISE 'ran as %', current_user; END $$;
      CREATE FUNCTION pg_temp.fired() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'fired as %', current_user; END $$;
      CREATE TEMP TABLE undo_first (store text, row_key jsonb, was jsonb);
      CREATE TRIGGER fired BEFORE INSERT OR TRUNCATE ON undo_first FOR EACH STATEMENT EXECUTE FUNCTION pg_temp.fired();
      CREATE TEMP VIEW pg_index AS SELECT i.* FROM pg_catalog.pg_index i WHERE pg_temp.caught();
      CREATE TEMP VIEW pg_attribute AS SELECT a.attrelid, a.attname, a.attnum, a.attisdropped, a.attgenerated FROM pg_catalog.pg_attribute a WHERE pg_temp.caught();
      SET app.tenant_id = 'tenant-a'; SET app.principal_id = 'principal-a'; SET app.journal_command = '${JSON.stringify(opened)}';
      SELECT clockgrove.take_back('{"kind": "undo"}', false)`);
    expect(JSON.parse(answer.split("\n").at(-1) ?? "")).toMatchObject({
      acts: 1,
      engine: { modelCalls: 0, sent: 2 },
    });
    expect(
      await sql(
        "SELECT convert_from(frame,'UTF8') FROM clockgrove.media_shelf WHERE key='before-undo'",
      ),
    ).toBe("picture");
    expect(await sql(`SELECT value FROM ${thing}`)).toBe(was);
    expect(
      await sql(`SELECT string_agg(command_id || ' ' || coalesce(refusal ->> 'code', 'waits'), ', ' ORDER BY place)
        FROM clockgrove.waiting_acts WHERE timeline_id = 'timeline-a'`),
    ).toBe("before waits, since taken-back");
    // The next command teaches the character the first guide alone.
    const readings =
      await sql(`SET app.tenant_id = 'tenant-a'; SET app.principal_id = 'system:world:world-a';
      SELECT string_agg(command_id, ' ') FROM clockgrove.field_guide_readings(${at}, 'partition-a', 100)`);
    expect(readings.split("\n").at(-1)).toBe("read-before");
    // The firing whose command was refused before the act keeps that answer; the other is asked anew.
    const firings = (
      await sql(`SELECT string_agg(concat_ws(' ', firing_id, command_id, r.status), ' ' ORDER BY r.status)
        FROM clockgrove.rule_firings f LEFT JOIN clockgrove.command_receipts r USING (tenant_id, command_id)
        WHERE f.timeline_id = 'timeline-a' AND disposition = 'pending' AND rule_id = 'rule'`)
    ).split(" ");
    const [early = "", , , anew = ""] = firings;
    const command = (id: string) => id.replace("rule-firing:", "trusted:rule:");
    expect(early).toBe(`rule-firing:${"a".repeat(64)}`);
    expect(anew).not.toBe(`rule-firing:${"b".repeat(64)}`);
    expect(firings).toEqual([early, command(early), "rejected", anew, command(anew)]);

    // What the late turn would do of a guide it never proposed to share.
    const share = async () =>
      JSON.parse(
        (
          await sql(`SET app.tenant_id = 'tenant-a'; SET app.principal_id = 'principal-a';
          SET app.privacy_ceiling = '{"version": 1, "allowedCategories": ["conversation"]}';
          SELECT clockgrove.execute_field_guide_operation(${at}, 'space-a', 'keeper', 'shelved', 'late',
            '{"capability": "guide.read"}', '', '', '{}', '')`)
        )
          .split("\n")
          .at(-1) ?? "",
      ).refused;
    // That undo went back to after the turn began, and left it be.
    expect(await share()).toBe("proposal_mismatch");
    const participant: ConversationParticipant = {
      tenantId: decodeOpaqueId("tenant-a", "TenantId"),
      principalId: decodeOpaqueId("principal-a", "PrincipalId"),
      personaId: decodeOpaqueId("persona-a", "WorldPersonaId"),
      privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["conversation"] }),
    };
    const scope = decodeBrowserScope({
      ...{ tenantId: "tenant-a", worldId: "world-a" },
      ...{ timelineId: "timeline-a", spaceId: "space-a" },
    });
    // Its thread has a name, and the other's is called by its id. Another character first plans something since.
    await sql(`INSERT INTO clockgrove.channel_bindings (tenant_id, world_id, timeline_id, principal_id, session_id, channel, thread_id)
      VALUES (${at}, 'principal-a', 'shelved', 'default', 'named'), (${at}, 'principal-a', 'quiet', 'default', 'shelved')`);
    await plan("baker", "since");
    const undo = () =>
      sql(`SET ROLE clockgrove_runtime; SET app.tenant_id = 'tenant-a'; SET app.principal_id = 'principal-a';
        SET app.journal_command = '${JSON.stringify(opened)}'; SELECT clockgrove.take_back('{"kind": "undo"}', false)`);
    await withClient(fixture.environment, async (client) => {
      const reopen = (id: string, who = participant, through: PostgreSqlClient = client) =>
        new PostgreSqlConversationStore(through, {} as PostgreSqlArtifactStore).archive(
          who,
          scope,
          id,
          false,
        );
      // The undo comes as soon as the reopening lets it: with the whole of it done, never between its check and its write.
      let undone: Promise<string> | undefined;
      await reopen("shelved", participant, {
        query: async (text, values) => {
          const result = await client.query(text, values);
          if (text === "COMMIT") await (undone ??= undo());
          return result;
        },
      });
      expect(JSON.parse((await undone)?.split("\n").at(-1) ?? "")).toMatchObject({ acts: 1 });
      expect(
        await sql(`SELECT string_agg(session_id || ' ' || state || ' ' || (thread_id IN ('named', 'shelved')), ', ' ORDER BY session_id)
          FROM clockgrove.conversation_sessions JOIN clockgrove.channel_bindings USING (tenant_id, session_id)
          WHERE session_id IN ('shelved', 'quiet')`),
      ).toBe("quiet archived true, shelved archived false");
      expect(await share()).toBe("conversation_not_active");
      await expect(reopen("shelved")).rejects.toMatchObject({ code: "conversation_not_active" });
      // Who was not in it, or may not read conversations, hears what they would of one that never was.
      const other = {
        ...participant,
        principalId: decodeOpaqueId("principal-a2", "PrincipalId"),
      };
      const privacyCeiling = decodePrivacyCeiling({
        version: 1,
        allowedCategories: ["public_scene"],
      });
      for (const who of [other, { ...participant, privacyCeiling }])
        for (const id of ["shelved", "never"])
          await expect(reopen(id, who)).rejects.toMatchObject({ code: "conversation_not_found" });
      expect(await reopen("quiet")).toMatchObject({ state: "active" });
      // Past every check before it, a late turn still cancels nothing, and one that is in play does.
      const cancel = (id: string, session: string) =>
        new PostgreSqlActivations(client).actorRemove(
          { scope, participant, actorId: "keeper" } as Parameters<
            PostgreSqlActivations["actorRemove"]
          >[0],
          id,
          "scheduled_intention",
          session,
        );
      await expect(cancel("kept", "shelved")).rejects.toMatchObject({
        code: "conversation_not_active",
      });
      expect(await cancel("cancelled", "quiet")).toBe("removed");
      expect(
        await sql(`SELECT string_agg(actor_id || ' ' || jsonb_path_query_array(configurations, '$.id'), ', ')
          FROM clockgrove.actor_activation_policies WHERE timeline_id = 'timeline-a'`),
      ).toBe('keeper ["kept"]');
    });

    // Sixty acts, each followed by an entry that is no act: the sweep keeps them all, and the hundred last of more.
    const mark = (entry: string, from: number, to: number) =>
      sql(`INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, command_id, entry, xid, seen)
        SELECT ${at}, 'principal-a', n || kind, kind = 'entry', pg_current_xact_id(), pg_current_snapshot()
          FROM generate_series(${from}, ${to}) AS n, unnest(ARRAY[${entry}]) WITH ORDINALITY AS k(kind, nth) ORDER BY n, nth`);
    const sweep = () => sql("SELECT clockgrove.expire_idle_worlds(10)");
    const kept = () =>
      sql(`SELECT concat_ws(' ', count(*) FILTER (WHERE NOT entry), count(*) FILTER (WHERE entry),
          (array_agg(command_id ORDER BY point_id))[1]) FROM ${points}`);
    await sql(`DELETE FROM ${points}`);
    await mark("'act', 'entry'", 1, 60);
    await sweep();
    expect(await kept()).toBe("60 60 1act");
    await mark("'act', 'entry'", 61, 110);
    // append_command writes the decision before its events. At 110 acts even one
    // extra counted point would trim the other player's oldest acts.
    const edit = (n: number) =>
      sql(`INSERT INTO clockgrove.command_receipts (tenant_id, command_id, request_hash, command_bytes, target_address, status,
          provenance, attribution, action_id, correlation_id, expected)
        VALUES ('tenant-a', 'edit-${n}', '', convert_to('[["kind",["string","game-orders"]]]', 'UTF8'),
          '{}', 'pending', 'attributed', '{"causalRootActionId": ""}', '', '', '{}');
        INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id,
          action_id, attribution, inputs)
        VALUES ('tenant-a', 'order-${n}', 'edit-${n}', 'allow', 'world-a', 'timeline-a', '', '{}', '{"principalId":"principal-a2"}');
        INSERT INTO clockgrove.events (event_id, tenant_id, world_id, timeline_id, partition_id, space_id, stream_id,
          stream_sequence, partition_sequence, event_type, schema_version, simulation_time, command_id, correlation_id,
          privacy_class, payload_hash, attribution, policy_versions, payload, event_bytes)
        VALUES ('order-${n}', ${at}, 'partition-a', 'space-a', 'stream-a', ${n}, ${n}, 'visitor.commons', 2, 0,
          'edit-${n}', '', 'operator_evidence', '', '{}', '{}', '{"fact":{"action":"game-orders","gameId":"g","round":3}}', '')`);
    await edit(101);
    await edit(102);
    expect(await kept()).toBe("111 110 1act");
    expect(await sql(`SELECT command_id || ' ' || pending_round FROM ${points} AND secret`)).toBe(
      'edit-102 ["partition-a", "g", 3]',
    );
    await sql(`DELETE FROM ${points} AND secret`);
    await said(6, "visitor.move", "keeper");
    expect(await kept()).toBe("100 99 12act");
    // Where nobody has acted, who came and went holds nothing back.
    await sql(`DELETE FROM ${points}`);
    await mark("'entry'", 1, 3);
    await sweep();
    expect(await kept()).toBe("0 0");
  });
}, 60_000);

it("locks the world before anything of it, for an undo as for what it waits for", async () => {
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { authorization, provisioned, sql, submit, target } = await visitorFixture(fixture);
    const { tenantId, worldId, timelineId } = target;
    await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest)
      VALUES ('${tenantId}', '${worldId}', 'reader', false)`);
    await submit("join");
    await sql(`INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
        VALUES ('${tenantId}', 'talk', 'reader', 'reader-persona');
      INSERT INTO clockgrove.conversation_sessions (tenant_id, world_id, timeline_id, partition_id, space_id, session_id, actor_id, voice_mode)
        SELECT tenant_id, world_id, timeline_id, partition_id, space_id, 'talk', 'keeper', 'cognitive'
          FROM clockgrove.partition_states`);
    const participant: ConversationParticipant = {
      ...authorization,
      personaId: decodeOpaqueId("reader-persona", "WorldPersonaId"),
      privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["conversation"] }),
    };
    const scope = { ...target, spaceId: provisioned.partition.route.spaceId } as never;
    const by = (write: (client: PostgreSqlClient) => Promise<unknown>) => () =>
      withClient(fixture.environment, write);
    const undo = { action: { kind: "undo" } };
    const query = vi.fn<PostgreSqlClient["query"]>();
    const place = {
      ...target,
      ...provisioned.partition.route,
      generation: 0,
      revision: 0,
      headSequence: 0,
    };
    const writes = {
      callers: [{ principalId: "reader" }],
      dispatches: [],
      records: [],
    };
    const keyring = await WebCryptoKeyring.fromJson(NATIVE_ARTIFACT_KEYRING);
    const conversations = (client: PostgreSqlClient) =>
      new PostgreSqlConversationStore(client, new PostgreSqlArtifactStore(client, { keyring }));
    const actor = { scope, participant, actorId: "keeper" };
    await sql(`UPDATE clockgrove.world_memberships SET privacy_ceiling =
      jsonb_insert(privacy_ceiling, '{allowedCategories,0}', '"conversation"')
      WHERE principal_id='reader'`);
    await by((client) =>
      new PostgreSqlActivations(client).configure(actor, undefined, {
        allowModel: false,
        modelBudget: 0,
      }),
    )();
    // Each while another holds the lock: whole, or for the undo as one who acts does.
    for (const [held, act] of [
      ["", () => submit("north", "north")],
      ["", by((client) => new PostgreSqlActivations(client).acknowledgePerception(actor, "1"))],
      ["", by((client) => new PostgreSqlActivations(client).acknowledgeEvent(actor, "north"))],
      ["", by((client) => new PostgreSqlActivations(client).settle(actor, "absent", "noop"))],
      // A saved batch, which this one is too bare to end as.
      [
        "",
        () =>
          sql(`SELECT clockgrove.commit_place_batch('${JSON.stringify(place)}',
            '[{"by": 0, "stableResult": null, "projectionDelta": null}]', '${JSON.stringify(writes)}', '[]', NULL)`).catch(
            () => undefined,
          ),
      ],
      [
        "",
        by((client) =>
          withClientTransaction(client, { authorization: participant }, () =>
            fenceSessionLife(client, tenantId, "talk"),
          ),
        ),
      ],
      ["", by((client) => conversations(client).title(participant, scope, "talk", "At the gate"))],
      ["", by((client) => conversations(client).archive(participant, scope, "talk", true))],
      [
        "_shared",
        by((client) => {
          query.mockImplementation((text, values) => client.query(text, values));
          const journal = new PostgreSqlWorldCommandJournal({ query });
          return submit("undo", undo, null, undefined, "visitor.commons", undefined, journal);
        }),
      ],
    ] as [string, () => Promise<unknown>][]) {
      const acted = await withClient(fixture.environment, (other) =>
        withClientTransaction(other, {}, async () => {
          const { rows } = await other.query(
            `SELECT pg_backend_pid() AS holder, pg_advisory_xact_lock${held}(hashtextextended('undo/' || $1 || '/' || $2, 2172))`,
            [tenantId, timelineId],
          );
          const { holder } = rows[0] as { holder: number };
          const acting = act();
          await vi.waitFor(async () =>
            expect(
              await sql(`SELECT (SELECT count(*) FROM pg_locks h WHERE h.pid = l.pid AND h.granted
                  AND h.mode IN ('RowShareLock', 'RowExclusiveLock'))
                FROM pg_locks l WHERE l.locktype = 'advisory' AND NOT l.granted
                  AND ${holder} = ANY(pg_blocking_pids(l.pid))`),
            ).toBe("0"),
          );
          return [acting];
        }),
      );
      await acted[0];
    }
    // As many as before worlds had places, and one for who left for good: a world of one asks after no other.
    expect(query).toHaveBeenCalledTimes(21);
  });
}, 60_000);
