// test-tier: 0
// test-seconds: 10
// test-claim: Every table that holds something of a world is listed in docs/protocols/undo.md, those that go back are the ones the
//  database restores, and no rule on them stands in an undo's way. An erasure ends undo from the moment it is due, and takes what
//  undo set aside of the erased thing, and no more. News that was taken back is not told.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { type DatabaseFixture, truthOf } from "./world-fixture.js";

it("names what an undo does with every store of a world", async () => {
  const doc = await readFile(
    path.resolve(import.meta.dirname, "../../../docs/protocols/undo.md"),
    "utf8",
  );
  const [, lists = ""] = doc.split("## Every store of a world");
  const [, back = "", kept = ""] = lists.split(/\*\*Goes back\.\*\*|\*\*Follows by/u);
  const named = (text: string) =>
    [...text.matchAll(/`([a-z]+(?:_[a-z]+)*)`/gu)].map(([, name]) => name!);
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    const names = async (query: string) =>
      (
        await truthOf(fixture)(`SELECT string_agg(name, ' ' ORDER BY name) FROM (${query}) q`)
      ).split(" ");
    const restored = await names("SELECT store AS name FROM clockgrove.undo_stores()");
    const notes = ["undo_images", "taken_back_rows"];
    expect(
      named(back)
        .filter((name) => !notes.includes(name))
        .sort(),
    ).toEqual(restored);
    const held =
      await names(`SELECT DISTINCT table_name::text AS name FROM information_schema.columns
      JOIN information_schema.tables USING (table_schema, table_name)
      WHERE table_schema IN ('clockgrove', 'clockgrove_birth') AND table_type = 'BASE TABLE' AND column_name IN
        ('world_id', 'timeline_id', 'session_id', 'process_id', 'snapshot_id', 'consolidation_id')`);
    const listed = new Set([...named(back), ...named(kept)]);
    expect(held.filter((name) => !listed.has(name))).toEqual([]);
    expect(
      await names(`SELECT coalesce(string_agg(tgrelid::regclass || '.' || tgname, ' '), 'none') AS name FROM pg_trigger
        WHERE tgrelid IN (SELECT ('clockgrove.' || store)::regclass FROM clockgrove.undo_stores())
          AND NOT tgisinternal AND tgtype & 32 = 0 AND pg_get_triggerdef(oid) NOT LIKE '%NOT clockgrove.taking_back()%'`),
    ).toEqual(["none"]);

    await database.applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
    const sql = truthOf(fixture);
    const A = "'tenant-a', 'world-a'";
    const images = () =>
      sql("SELECT count(*) FROM clockgrove.undo_images WHERE timeline_id = 'timeline-a'");
    expect(await images()).not.toBe("0");
    await sql(`INSERT INTO clockgrove.media_desk_gone (tenant_id, world_id, item_id, principal_id)
      VALUES (${A}, 'photo', 'principal-a')`);
    expect(await images()).toBe("0");

    // Of the photo: words on it, a character's sight of it, what they made of that, and what a run then wrote.
    const seen = { participants: ["brought.photo"] };
    const episode = { episodeId: "episode-1", sourceEventId: "seen" };
    const aside: [string, object][] = [
      ["media_writings", { object_id: "brought.photo", words: "gone" }],
      ["cognitive_events", { event_id: "seen", event_type: "ActorPerceived", payload: seen }],
      ["cognitive_events", { event_id: "kept", event_type: "EpisodeRecorded", payload: episode }],
      ["consolidation_jobs", { result: { source: "episode-1" } }],
      ["rule_firings", { trigger: "perceived:seen:1" }],
      ["document_change_sets", { change_set_id: "read", run_id: "run-1" }],
      ["document_change_sets", { change_set_id: "after", run_id: "run-2" }],
      ["actor_document_versions", { document_id: "diary", version: 2, change_set_id: "read" }],
      ["actor_document_versions", { document_id: "diary", version: 3, change_set_id: "after" }],
    ];
    const others: [string, object][] = [
      ["media_writings", { object_id: "brought.letter", words: "stays" }],
      ["cognitive_events", { event_id: "other", event_type: "ActorPerceived", payload: {} }],
      ["consolidation_jobs", { result: { source: "episode-2" } }],
      ["actor_document_versions", { document_id: "diary", version: 1, change_set_id: "before" }],
    ];
    await sql(`DELETE FROM clockgrove.taken_back_rows WHERE timeline_id = 'timeline-a';
      INSERT INTO clockgrove.taken_back_rows (tenant_id, world_id, timeline_id, store, held, line)
        SELECT ${A}, 'timeline-a', one ->> 0, one -> 1, 0
          FROM jsonb_array_elements('${JSON.stringify([...aside, ...others])}') AS one`);
    await sql(`INSERT INTO clockgrove.media_forgettings (tenant_id, world_id, object_id)
        VALUES (${A}, 'brought.photo');
      INSERT INTO clockgrove.media_forgotten_runs (tenant_id, world_id, run_id, object_id, marked_at)
        VALUES (${A}, 'run-1', 'brought.photo', statement_timestamp())`);
    const left = await sql(`SELECT json_agg(json_build_array(store, held) ORDER BY entry_id)
      FROM clockgrove.taken_back_rows WHERE timeline_id = 'timeline-a'`);
    // A change set says who wrote and when, not what.
    expect(JSON.parse(left)).toEqual([
      ...aside.filter(([s]) => s === "document_change_sets"),
      ...others,
    ]);

    // The second event is taken back. One signal of it was not sent yet, and one had gone to an address.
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
        INSERT INTO clockgrove.member_news_signals (tenant_id, world_id, timeline_id, principal_id, event_id, version, decision, space_id, told)
          VALUES (${member(who)}, 'signal', 1, '{"status": "approved"}', 'space-a', '${news(...(who === sent ? [second] : [first, second]))}');
        INSERT INTO clockgrove.member_news_addresses (tenant_id, world_id, timeline_id, principal_id, space_id, address, subscription_id, sealed, signal_id, attempt_at)
          SELECT ${member(who)}, 'space-a', repeat(n::text, 64), n::text, '', signal, CASE WHEN signal IS NOT NULL THEN statement_timestamp() END
            FROM (VALUES (1, 'signal'), (2, ${who === sent ? "NULL" : "'signal'"})) AS own(n, signal)`);
    await sql(`INSERT INTO clockgrove.taken_back (tenant_id, world_id, timeline_id, partition_id, after_sequence, through_sequence)
        VALUES (${A}, 'timeline-a', 'partition-a', 1, 2);
      SELECT clockgrove.reconcile_news(${A}, 'timeline-a')`);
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
        (SELECT json_agg(s.event_id) FROM clockgrove.member_news_signals s WHERE s.principal_id = p.principal_id),
        (SELECT count(a.signal_id) FROM clockgrove.member_news_addresses a WHERE a.principal_id = p.principal_id)))
      FROM clockgrove.member_news_places p`);
    expect(JSON.parse(told)).toEqual({
      [unsent]: [JSON.parse(news(first)), 0, null, 0],
      [sent]: [{}, 2, ["signal"], 0],
    });
  });
}, 60_000);
