// test-tier: 1
// test-seconds: 2
// test-claim: Family retirement removes private play records and undo copies without losing another player's records or physical rulings.
// test-reason: Requires PostgreSQL history triggers, cascade constraints and transaction rollback.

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
      INSERT INTO clockgrove.undo_lines (tenant_id,world_id,timeline_id) SELECT DISTINCT t,w,w FROM plays;
      INSERT INTO clockgrove.player_history
        (tenant_id,world_id,timeline_id,principal_id,act_id,partition_id,through_sequence,summary)
        SELECT t,w,w,p,label,w,1,jsonb_build_object('text',label) FROM plays;
      INSERT INTO clockgrove.taken_back_rows (tenant_id,world_id,timeline_id,store,held,line)
        SELECT tenant_id,world_id,timeline_id,'player_history',to_jsonb(h),1 FROM clockgrove.player_history h;
      UPDATE clockgrove.player_history SET summary='{}';
      WITH receipts AS (
        INSERT INTO clockgrove.command_receipts (tenant_id,command_id,request_hash,command_bytes,target_address,
          status,provenance,attribution,action_id,correlation_id,expected,authority_decision_id,committed_at)
        SELECT t,'try-'||label,'','x'::bytea,'{}','committed','attributed','{}',label,label,'{}',label,now()
          FROM plays RETURNING command_id)
      INSERT INTO clockgrove.authority_decisions
        (tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,action_id,attribution,inputs)
        SELECT t,label,command_id,'allow',w,w,label,jsonb_build_object('causalRootActionId',label),
          jsonb_build_object('principalId',p,'referee',jsonb_build_object('action',label))
          FROM receipts JOIN plays ON command_id='try-'||label;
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
    const inspect = [
      ...stores.map((store) => `SELECT principal_id,world_id,tenant_id FROM clockgrove.${store}`),
      "SELECT held->>'principal_id',world_id,tenant_id FROM clockgrove.taken_back_rows",
      "SELECT row_key->>'principal_id',row_key->>'world_id',tenant_id FROM clockgrove.undo_images",
      "SELECT principal_id,world_id,tenant_id FROM clockgrove.player_mutes",
      "SELECT principal_id,town_id,tenant_id FROM clockgrove.hint_rulings",
    ];
    const state = () =>
      db.truth(
        inspect
          .map(
            (sql, i) =>
              `SELECT ${i},string_agg(p||'/'||w||'/'||right(t,1),',' ORDER BY p COLLATE "C",w COLLATE "C",t) FROM (${sql}) data(p,w,t)`,
          )
          .join(" UNION ALL ") + " ORDER BY 1",
      );
    const kept = "friend/shared/a,principal-j-a/other/a,principal-j-a/town/b";
    const all =
      "friend/shared/a,guest:one/shared/a,principal-j-a/mine/a,principal-j-a/other/a,principal-j-a/town/a,principal-j-a/town/b";
    const before = await state();
    expect(before.split("\n").slice(0, stores.length + 1)).toEqual(
      [...stores, "taken_back_rows"].map((_, i) => `${i}|${all}`),
    );
    expect(await db.truth("SELECT count(*) FROM clockgrove.undo_images")).toBe("12");
    const retire = "SELECT clockgrove.retire_player_journal('tenant-j-a','town','guest:one')";
    await db.truth(`BEGIN; ${retire}; ROLLBACK`);
    expect(await state()).toBe(before);
    for (const operation of [retire, retire.replace("guest:one", "principal-j-a")]) {
      expect(await db.truth(operation)).toBe("f");
      expect(await state()).toBe(
        [
          ...[...stores, "taken_back_rows"].map((_, i) => `${i}|${kept}`),
          "14|friend/shared/a,friend/shared/a,principal-j-a/other/a,principal-j-a/other/a,principal-j-a/town/b,principal-j-a/town/b",
          `15|${kept}`,
          "16|principal-j-a/other/a,principal-j-a/town/b",
        ].join("\n"),
      );
      expect(
        await db.truth("SELECT count(*) FROM clockgrove.authority_decisions WHERE outcome='allow'"),
      ).toBe("6");
    }
  } finally {
    await db.close();
  }
});
