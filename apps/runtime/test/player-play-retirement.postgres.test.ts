// test-tier: 1
// test-seconds: 2
// test-claim: Family retirement removes private play records and undo copies without losing another player's records or physical rulings.
// test-reason: Requires PostgreSQL history triggers, cascade constraints and transaction rollback.

import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { openJournalDatabase } from "./journal-request.js";

it("forgets private play across the family even when history can be taken back", async () => {
  const db = await openJournalDatabase(1);
  try {
    // No current memberships. Each player has left a copy of every kind.
    await db.truth(`
      INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES
        ('tenant-j-a','guest:one'),('tenant-j-a','friend'),('tenant-j-b','principal-j-a');
      INSERT INTO clockgrove.worlds (tenant_id,world_id,encrypted_player_journal) VALUES
        ('tenant-j-a','town',true),('tenant-j-a','mine',true),('tenant-j-a','shared',true),
        ('tenant-j-a','other',true),('tenant-j-b','town',true);
      INSERT INTO clockgrove_birth.kept_worlds (tenant_id,world_id,person_id,guest,town_world_id) VALUES
        ('tenant-j-a','mine','principal-j-a',false,'town'),('tenant-j-a','shared','friend',false,'town');
      INSERT INTO clockgrove_management.guest_claims (tenant_id,world_id,guest_id,account_id,pass_digest)
        VALUES ('tenant-j-a','town','guest:one','principal-j-a','fixture');
      CREATE TEMP TABLE plays AS SELECT * FROM (VALUES
        ('tenant-j-a','town','principal-j-a','account'),
        ('tenant-j-a','mine','principal-j-a','keeper'),
        ('tenant-j-a','shared','guest:one','visitor'),
        ('tenant-j-a','shared','friend','friend'),
        ('tenant-j-a','other','principal-j-a','elsewhere'),
        ('tenant-j-b','town','principal-j-a','outside')
      ) AS seed(t,w,p,label);
      INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id) SELECT DISTINCT t,w,w FROM plays;
      INSERT INTO clockgrove.player_history
        (tenant_id,world_id,timeline_id,principal_id,act_id,partition_id,through_sequence,summary)
        SELECT t,w,w,p,label,w,1,jsonb_build_object('text',label) FROM plays;
      INSERT INTO clockgrove.taken_back_rows (tenant_id,world_id,timeline_id,store,held,line)
        SELECT tenant_id,world_id,timeline_id,'player_history',to_jsonb(h),1 FROM clockgrove.player_history h WHERE world_id IN ('mine','shared');
      UPDATE clockgrove.player_history SET summary='{}';
      -- The archived branch only has undo images left.
      INSERT INTO clockgrove.timelines
        (tenant_id,world_id,timeline_id,kind,state,parent_timeline_id,archived_at)
        VALUES ('tenant-j-a','shared','copy','branch','archived','shared',now());
      INSERT INTO clockgrove.player_history
        (tenant_id,world_id,timeline_id,principal_id,act_id,partition_id,through_sequence,summary)
        SELECT t,w,'copy',p,label,w,1,to_jsonb(label) FROM plays WHERE label='visitor';
      DELETE FROM clockgrove.player_history WHERE timeline_id='copy';
      WITH receipts AS (
        INSERT INTO clockgrove.command_receipts (tenant_id,command_id,request_hash,command_bytes,target_address,
          status,provenance,attribution,action_id,correlation_id,expected,authority_decision_id,committed_at)
        SELECT t,'try-'||label,'','x'::bytea,'{}','committed','attributed',jsonb_build_object('causalRootActionId',label),label,label,'{}',label,now()
          FROM plays RETURNING command_id)
      INSERT INTO clockgrove.authority_decisions
        (tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,action_id,attribution,inputs)
        SELECT t,label,command_id,'allow',w,w,label,jsonb_build_object('causalRootActionId',label),
          jsonb_build_object('principalId',p,'referee',jsonb_build_object('action',label))
          FROM receipts JOIN plays ON command_id='try-'||label;
      WITH fork AS (INSERT INTO clockgrove.command_receipts (tenant_id,command_id,request_hash,command_bytes,target_address,
        status,provenance,attribution,action_id,correlation_id,expected,authority_decision_id,committed_at)
        VALUES ('tenant-j-a','trusted:fork:copy','','x'::bytea,'{}','committed','attributed','{"causalRootActionId":"copy"}','copy','copy','{}','copy',now()) RETURNING command_id)
      INSERT INTO clockgrove.authority_decisions
        (tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,action_id,attribution,inputs)
        SELECT 'tenant-j-a','copy',command_id,'allow','shared','shared','copy','{"causalRootActionId":"copy"}','{}' FROM fork;
      INSERT INTO clockgrove.fork_manifests (tenant_id,world_id,parent_timeline_id,branch_timeline_id,
        fork_request_id,command_id,schema_version,manifest,manifest_hash,barrier_pause_ms,barrier_snapshot,
        physical_members,principal_id,authority_decision_id)
        VALUES ('tenant-j-a','shared','shared','copy','copy','trusted:fork:copy',1,'{}',repeat('c',64),0,
          pg_current_snapshot(),'[]','friend','copy');
      INSERT INTO clockgrove.waiting_acts
        (tenant_id,world_id,timeline_id,space_id,command_id,principal_id,persona_id,act,takes,request_hash,request)
        SELECT t,w,w,w,label,p,label,'say',1,repeat('a',64),to_jsonb(label) FROM plays;
      INSERT INTO clockgrove.living_reports
        (tenant_id,world_id,timeline_id,space_id,principal_id,persona_id,report_id,operation,receipt,has_words)
        SELECT t,w,w,w,p,label,gen_random_uuid(),'play_say','{}',true FROM plays;
      INSERT INTO clockgrove.living_report_words
        (tenant_id,world_id,timeline_id,space_id,principal_id,report_id,words)
        SELECT tenant_id,world_id,timeline_id,space_id,principal_id,report_id,persona_id FROM clockgrove.living_reports;
      INSERT INTO clockgrove.member_feed_cursors
        (tenant_id,world_id,timeline_id,principal_id,journal_position,guest_opening)
        SELECT t,w,w,p,1,label FROM plays;
      INSERT INTO clockgrove.turn_choices SELECT t,w,w,p,true,true,to_jsonb(label) FROM plays;
      INSERT INTO clockgrove.earlier_places
        (tenant_id,world_id,space_id,principal_id,persona_id,room,observation,taken)
        SELECT t,w,w,p,label,w,to_jsonb(label),'{}' FROM plays;
      INSERT INTO clockgrove.hint_requests
        (tenant_id,world_id,timeline_id,principal_id,persona_id,words,cost,outcome,ruling)
        SELECT t,w,w,p,label,label,1,'given',label FROM plays;
      INSERT INTO clockgrove.hint_rulings
        SELECT t,w,p,label,gen_random_uuid(),label FROM plays WHERE w IN ('town','other');
      INSERT INTO clockgrove.player_mutes SELECT t,w,p,'someone',label,label FROM plays;
      INSERT INTO clockgrove.player_mutes VALUES ('tenant-j-a','shared','friend','guest:one','visitor','visitor');
      INSERT INTO clockgrove.member_news SELECT t,w,w,p,1,to_jsonb(label) FROM plays;
      INSERT INTO clockgrove.member_news_places
        (tenant_id,world_id,timeline_id,principal_id,space_id,looked_through)
        SELECT t,w,w,p,w,1 FROM plays;
      INSERT INTO clockgrove.member_news_addresses
        (tenant_id,world_id,timeline_id,principal_id,space_id,address,subscription_id,sealed)
        SELECT t,w,w,p,w,repeat('a',64),label,label FROM plays;
      INSERT INTO clockgrove.member_news_signals
        (tenant_id,world_id,timeline_id,principal_id,event_id,version,decision)
        SELECT t,w,w,p,label,1,to_jsonb(label) FROM plays;`);

    const stores = [
      "player_history",
      "player_attempt_words",
      "waiting_acts",
      "living_reports",
      "living_report_words",
      "member_feed_cursors",
      "turn_choices",
      "earlier_places",
      "hint_requests",
      "member_news",
      "member_news_places",
      "member_news_addresses",
      "member_news_signals",
    ];
    const inspect = {
      ...Object.fromEntries(
        stores.map((store) => [
          store,
          `SELECT principal_id,world_id,tenant_id FROM clockgrove.${store}`,
        ]),
      ),
      taken_back_rows:
        "SELECT held->>'principal_id',world_id,tenant_id FROM clockgrove.taken_back_rows",
      undo_images:
        "SELECT row_key->>'principal_id',row_key->>'world_id',tenant_id FROM clockgrove.undo_images",
      player_mutes: "SELECT principal_id,world_id,tenant_id FROM clockgrove.player_mutes",
      hint_rulings: "SELECT principal_id,town_id,tenant_id FROM clockgrove.hint_rulings",
    };
    const state = async () => {
      const rows = await db.truth(
        Object.entries(inspect)
          .map(
            ([store, sql]) =>
              `SELECT '${store}',string_agg(p||'/'||w||'/'||right(t,1),',' ORDER BY p COLLATE "C",w COLLATE "C",t) FROM (${sql}) data(p,w,t)`,
          )
          .join(" UNION ALL "),
      );
      return Object.fromEntries(rows.split("\n").map((row) => row.split("|")));
    };
    const common = (players: string) => Object.fromEntries(stores.map((store) => [store, players]));
    const kept = "friend/shared/a,principal-j-a/other/a,principal-j-a/town/b";
    const all =
      "friend/shared/a,guest:one/shared/a,principal-j-a/mine/a,principal-j-a/other/a,principal-j-a/town/a,principal-j-a/town/b";
    const before = await state();
    expect(before).toEqual({
      ...common(all),
      taken_back_rows: "friend/shared/a,guest:one/shared/a,principal-j-a/mine/a",
      undo_images:
        "friend/shared/a,friend/shared/a,guest:one/shared/a,guest:one/shared/a,guest:one/shared/a,guest:one/shared/a,principal-j-a/mine/a,principal-j-a/mine/a",
      player_mutes: `friend/shared/a,${all}`,
      hint_rulings: "principal-j-a/other/a,principal-j-a/town/a,principal-j-a/town/b",
    });
    const retire = "SELECT clockgrove.retire_player_journal('tenant-j-a','town','guest:one')";
    // An undo takes its exclusive line before the adapter reads the world.
    // Once retirement is waiting on that line, the read must still succeed.
    await db.withMigrator(async (admin) => {
      await db.withMigrator(async (undo) => {
        const pid = async (client: typeof admin) =>
          Number(
            ((await client.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number }).pid,
          );
        const [holder, waiter] = await Promise.all([pid(undo), pid(admin)]);
        await admin.query("BEGIN");
        try {
          let retiring!: ReturnType<typeof admin.query>;
          await withClientTransaction(undo, {}, async () => {
            await undo.query(
              "SELECT pg_advisory_xact_lock(hashtextextended('undo/tenant-j-a/shared', 2172))",
            );
            retiring = admin.query(retire);
            await expect
              .poll(() => db.truth(`SELECT ${holder}=ANY(pg_blocking_pids(${waiter}))`))
              .toBe("t");
            const worlds = await undo.query(`SELECT world_id FROM clockgrove.worlds
              WHERE tenant_id='tenant-j-a' AND world_id IN ('town','mine','shared') FOR SHARE NOWAIT`);
            expect(worlds.rows).toHaveLength(3);
          });
          expect((await retiring).rows).toEqual([{ retire_player_journal: false }]);
          expect(
            (
              await admin.query(
                "SELECT FROM clockgrove.player_history WHERE world_id='shared' AND principal_id='guest:one'",
              )
            ).rows,
          ).toEqual([]);
        } finally {
          await admin.query("ROLLBACK");
        }
      });
    });
    expect(await state()).toEqual(before);
    for (const operation of [retire, retire.replace("guest:one", "principal-j-a")]) {
      expect(await db.truth(operation)).toBe("f");
      expect(await state()).toEqual({
        ...common(kept),
        taken_back_rows: "friend/shared/a",
        undo_images: "friend/shared/a,friend/shared/a",
        player_mutes: kept,
        hint_rulings: "principal-j-a/other/a,principal-j-a/town/b",
      });
      expect(
        await db.truth("SELECT count(*) FROM clockgrove.authority_decisions WHERE outcome='allow'"),
      ).toBe("7");
    }
  } finally {
    await db.close();
  }
});
