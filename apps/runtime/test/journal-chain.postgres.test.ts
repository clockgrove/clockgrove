// test-tier: 1
// test-seconds: 6
// test-claim: A copy reads only the unchecked journal suffix and nightly verification quarantines damaged history.
// test-reason: Count real PostgreSQL tuple reads across two ages and a backup round trip.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withRestoredHistory } from "../../../scripts/database/restore.mjs";
import {
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it("checks the same suffix at ten and three hundred days", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const { partition } = await provisionTestWorld(fixture, world, "author");
    const { tenantId, worldId, timelineId } = partition.target;
    const args = `'${tenantId}','${worldId}','${timelineId}'`;
    const sql = truthOf(fixture);
    await sql(`INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT ${args},space_id,'author','membership','persona','{}','{runtime:world-author}','{"version":1,"allowedCategories":["private_cognition"]}',now() FROM clockgrove.timeline_partitions LIMIT 1`);
    const check = `SET app.tenant_id='${tenantId}'; SET app.principal_id='author'; SET app.privacy_ceiling='{"version":1,"allowedCategories":["private_cognition"]}';
          SELECT clockgrove.fork_journal_intact(${args});`;
    // Ten events per simulated day. Keep the stored envelope and receipt in agreement.
    const append = async (first: number, last: number) => {
      await sql(`SET lock_timeout='3s'; CREATE TEMP TABLE batch AS
          SELECT e::clockgrove.journal_events AS sample, n, head_sequence+n-${first}+1 AS seq,
          convert_from(event_bytes,'UTF8')::jsonb || jsonb_build_object('eventId','day-'||n,
          'partitionSequence',(head_sequence+n-${first}+1)::text,'streamSequence',(head_sequence+n-${first}+1)::text,
          'simulationTime',(n::bigint*8640000)::text) AS body
          FROM (SELECT * FROM clockgrove.journal_events ORDER BY journal_position LIMIT 1) e
          JOIN clockgrove.timeline_partitions USING(tenant_id,timeline_id,partition_id)
          CROSS JOIN generate_series(${first},${last}) n;
          SET session_replication_role=replica;
          UPDATE clockgrove.command_receipts SET canonical_event_ids=canonical_event_ids||ARRAY(SELECT body->>'eventId' FROM batch),
          result=jsonb_set(result,'{events}',(result->'events')||(SELECT jsonb_agg(body) FROM batch))
          WHERE command_id=(SELECT (sample).command_id FROM batch LIMIT 1);
          UPDATE clockgrove.timeline_partitions SET head_sequence=(SELECT max(seq) FROM batch)
          WHERE partition_id=(SELECT (sample).partition_id FROM batch LIMIT 1);
          SET session_replication_role=origin;
          INSERT INTO clockgrove.journal_events OVERRIDING SYSTEM VALUE
          SELECT (jsonb_populate_record(sample,jsonb_build_object('event_id',body->>'eventId',
          'journal_position',pos,'partition_sequence',seq,'stream_sequence',seq,'simulation_time',body->>'simulationTime',
          'event_bytes',convert_to(body::text,'UTF8')))).*
          FROM (SELECT *, nextval(pg_get_serial_sequence('clockgrove.journal_events','journal_position')) pos FROM batch ORDER BY n) b`);
    };
    const measure = async () => {
      const counts = [];
      for (let i = 0; i < 3; i++) {
        const rows = (
          await sql(
            check +
              `SELECT sum(seq_tup_read+coalesce(idx_tup_fetch,0)) FROM pg_stat_xact_user_tables WHERE schemaname='clockgrove' AND relname IN ('journal_events','command_receipts')`,
          )
        ).split("\n");
        expect(rows.at(-2)).toBe("t");
        counts.push(Number(rows.at(-1)));
      }
      return counts;
    };
    await append(1, 100);
    const audit = async () => {
      await sql(
        "UPDATE clockgrove.journal_chains SET attempted_on=(now() AT TIME ZONE 'UTC')::date-1",
      );
      return (
        await sql(
          "SET ROLE clockgrove_runtime; SELECT damaged_world,damaged_timeline FROM clockgrove.audit_next_journal(clockgrove.claim_journal_audit())",
        )
      )
        .split("\n")
        .at(-1);
    };
    // Pause inside the full comparison. A writer must commit before the
    // audit resumes, and its event must remain outside the certified point.
    const receipts = "clockgrove.journal_receipts_match(text,text,text)";
    await sql(`ALTER FUNCTION ${receipts} RENAME TO original_receipts;
      CREATE FUNCTION clockgrove.journal_receipts_match(t text,w text,tl text)
      RETURNS boolean LANGUAGE plpgsql STABLE AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(3576);
        RETURN clockgrove.original_receipts(t,w,tl);
      END $$;
      UPDATE clockgrove.journal_chains SET attempted_on=NULL`);
    const token = await sql("SELECT clockgrove.claim_journal_audit()");
    await withClient(fixture.environment, async (gate) => {
      await gate.query("SELECT pg_advisory_lock(3576)");
      const scan = sql(`SELECT * FROM clockgrove.audit_next_journal('${token}')`);
      scan.catch(() => undefined);
      try {
        await expect
          .poll(() =>
            sql(
              "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND objid=3576 AND NOT granted",
            ),
          )
          .toBe("1");
        await append(101, 101);
      } finally {
        await gate.query("SELECT pg_advisory_unlock(3576)");
      }
      expect(await scan).toBe("|");
    });
    await sql(`DROP FUNCTION ${receipts};
      ALTER FUNCTION clockgrove.original_receipts(text,text,text) RENAME TO journal_receipts_match`);
    expect(
      await sql("SELECT sum(head_sequence-checked_sequence) FROM clockgrove.journal_chains"),
    ).toBe("1");
    const young = await measure();
    await append(102, 3000);
    expect(await audit()).toBe("|");
    await append(3001, 3001);
    const old = await measure();
    expect({ young, old }).toEqual({ young: [1, 1, 1], old: [1, 1, 1] });
    const verify =
      "SELECT damaged_world,damaged_timeline FROM clockgrove.audit_next_journal(clockgrove.claim_journal_audit());";
    const due = "UPDATE clockgrove.journal_chains SET attempted_on=NULL;";
    const point = "SELECT sum(checked_sequence) FROM clockgrove.journal_chains;";
    const before = await sql(point);
    await append(3002, 3002);
    // Each transaction injects storage damage behind the writer, then rolls back.
    for (const n of [1, 3001]) {
      const target = `WHERE event_id='day-${n}'`;
      for (const damage of [
        `UPDATE clockgrove.journal_events SET payload='{}' ${target}`,
        `DELETE FROM clockgrove.journal_events ${target}`,
        `ALTER TABLE clockgrove.journal_events ALTER COLUMN journal_position SET GENERATED BY DEFAULT; UPDATE clockgrove.journal_events SET journal_position=-journal_position WHERE event_id IN ('day-${n}','day-${n + 1}')`,
        `INSERT INTO clockgrove.journal_events OVERRIDING SYSTEM VALUE
         SELECT (jsonb_populate_record(e,'{"event_id":"extra","partition_sequence":99999,"stream_sequence":99999,"journal_position":99999}')).*
         FROM clockgrove.journal_events e ${target}`,
      ]) {
        const lines = (
          await sql(`BEGIN; SET LOCAL session_replication_role=replica; ${damage};
         ${check} ${due} ${verify} ${point} ${check} ROLLBACK`)
        ).split("\n");
        expect(lines.at(-2), damage).toBe("f");
        expect(lines, damage).toContain(`${worldId}|${timelineId}`);
        expect(lines, damage).toContain(before);
        if (n === 3001)
          expect(
            lines.filter((x) => x === "f"),
            damage,
          ).toHaveLength(2);
      }
    }
    // Inject the database errors at the read boundary without damaging disk.
    for (const [code, signature] of [
      ["XX001", "journal_receipts_match(t text,w text,tl text)"],
      ["XX002", "journal_matches(t text,w text,tl text,from_birth boolean)"],
    ]) {
      const lines = (
        await sql(`BEGIN;
        CREATE OR REPLACE FUNCTION clockgrove.${signature} RETURNS boolean LANGUAGE plpgsql STABLE
          AS $$ BEGIN RAISE EXCEPTION USING ERRCODE='${code}'; END $$;
        ${due} ${verify} ${point} ${verify}
        SELECT bool_and(damaged AND attempted_on=(now() AT TIME ZONE 'UTC')::date) FROM clockgrove.journal_chains;
        ROLLBACK`)
      ).split("\n");
      expect(lines.slice(-4)).toEqual([`${worldId}|${timelineId}`, before, "t", "ROLLBACK"]);
    }
    // A receipt-only change cannot affect the event hash.
    expect(
      await sql(`BEGIN; SET LOCAL session_replication_role=replica;
         UPDATE clockgrove.command_receipts SET result=jsonb_set(result,'{events,0,payload}','{"bad":true}')
         WHERE canonical_event_ids @> ARRAY['day-1'];
         ${due} ${verify} ROLLBACK`),
    ).toContain(`${worldId}|${timelineId}`);
    expect(await audit()).toBe("|");
    expect(await sql(verify)).toBe("");
    expect(BigInt(await sql(point))).toBe(BigInt(before) + 2n);
    await withRestoredHistory(fixture, async (restored: DatabaseFixture["environment"]) => {
      const read = truthOf(fixture, restored.PGDATABASE);
      expect((await read(check)).split("\n").at(-1)).toBe("t");
      expect(await read(due + verify)).toContain("\n|");
      // Reinstall from the populated pre-chain shape using the deployed forward SQL.
      const hashes =
        "SELECT partition_id,head_hash,checked_hash,checked_sequence FROM clockgrove.journal_chains ORDER BY partition_id";
      const expected = await read(hashes);
      const upgrade = readFileSync(
        new URL("../../../db/migrations/202701011921-journal-chain.sql", import.meta.url),
        "utf8",
      );
      const locks =
        await read(`BEGIN; SET ROLE clockgrove_migrator; DROP TABLE clockgrove.journal_chains;
         DROP FUNCTION clockgrove.audit_next_journal(uuid),clockgrove.claim_journal_audit(),clockgrove.open_journal_chain(),clockgrove.extend_journal_chain(),
         clockgrove.journal_leaf(clockgrove.journal_events),clockgrove.journal_fold(bytea,bytea[]),clockgrove.journal_matches(text,text,text,boolean),
         clockgrove.journal_receipts_match(text,text,text) CASCADE;
         ${upgrade}
         SELECT count(*) FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory';
         COMMIT`);
      expect(locks.split("\n").at(-2)).toBe("0");
      expect(await read(hashes)).toBe(expected);
      expect((await read(check)).split("\n").at(-1)).toBe("t");
    });
  });
});
