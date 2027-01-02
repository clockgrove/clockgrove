// test-tier: 1
// test-seconds: 2
// test-claim: Pending erasure survives disconnect and fences waiting and renewed town and private memberships until cleanup.
// test-reason: Requires PostgreSQL transaction snapshots, real admission triggers and independent connections.

import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { openJournalDatabase } from "./journal-request.js";

it("keeps both claimed identities out while a family erasure is pending", async () => {
  const db = await openJournalDatabase(1);
  try {
    const begin =
      "SELECT clockgrove.begin_player_erasure('tenant-j-a','town','principal-j-a') AS id";
    const enter = (world: string, principal: string, space: string, tenant = "tenant-j-a") =>
      `INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        VALUES ('${tenant}','${world}','${world}','${space}','${principal}','${space}','${principal}',
          ARRAY['world-member'],ARRAY['runtime:world-command'],'{"version":1,"allowedCategories":["public_scene"]}',now())`;
    for (const sql of [begin, "SELECT * FROM clockgrove.pending_player_erasures"]) {
      await expect(db.clients[0]!.query(sql)).rejects.toMatchObject({ code: "42501" });
    }
    await db.truth(`
      INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES
        ('tenant-j-a','guest:one'),('tenant-j-a','friend'),('tenant-j-b','principal-j-a');
      INSERT INTO clockgrove.worlds (tenant_id,world_id,encrypted_player_journal) VALUES
        ('tenant-j-a','town',true),('tenant-j-a','mine',true),('tenant-j-a','shared',true),
        ('tenant-j-a','other',true),('tenant-j-b','town',true);
      INSERT INTO clockgrove_birth.kept_worlds (tenant_id,world_id,person_id,guest,town_world_id) VALUES
        ('tenant-j-a','mine','principal-j-a',false,'town'),('tenant-j-a','shared','friend',false,'town');
      INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id)
        SELECT tenant_id,world_id,world_id FROM clockgrove.worlds WHERE encrypted_player_journal;
      INSERT INTO clockgrove_management.guest_claims (tenant_id,world_id,guest_id,account_id,pass_digest)
        VALUES ('tenant-j-a','town','guest:one','principal-j-a','fixture');
      ${enter("town", "principal-j-a", "old")};
      ${enter("shared", "guest:one", "suspended")};
      ${enter("shared", "friend", "owner")};
      UPDATE clockgrove.world_memberships SET roles=ARRAY['owner'],
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'
        WHERE space_id='owner';
      INSERT INTO clockgrove.visitor_moderation_settings (tenant_id,world_id,last_id)
        VALUES ('tenant-j-a','shared',1);
      INSERT INTO clockgrove.visitor_reviews (tenant_id,world_id,review_id,speaker,targets,flagged)
        VALUES ('tenant-j-a','shared',1,'guest:one','{}',true);
      INSERT INTO clockgrove.player_journal_keys VALUES
        ('tenant-j-a','mine','guest:one','fixture',decode(repeat('01',61),'hex'));
    `);
    const owner = `SET app.tenant_id='tenant-j-a'; SET app.principal_id='friend';
      SET app.caller_kind='person'; SET app.authentication_method='issuer-token';
      SET app.privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}';`;
    await db.truth(`${owner}
      SELECT clockgrove.act_on_visitor_flag('tenant-j-a','shared',1,'remove','mistake')`);
    const state = () =>
      db.truth(`SELECT count(*) FROM clockgrove.pending_player_erasures;
      SELECT count(*) FROM clockgrove.world_memberships WHERE space_id='old' AND revoked_at IS NULL;
      SELECT count(*) FROM clockgrove.player_journal_keys`);
    await db.withMigrator(async (writer) => {
      await writer.query(`DO $$ BEGIN
        PERFORM clockgrove.begin_player_erasure('tenant-j-a','world-j-a','principal-j-a');
        RAISE EXCEPTION 'accepted unencrypted world';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'This world does not encrypt player journals. Its owner can recreate it to support erasure.' THEN RAISE; END IF;
      END $$`);
      await withClientTransaction(
        writer,
        { begin: "BEGIN ISOLATION LEVEL REPEATABLE READ" },
        async () => {
          await writer.query(`DO $$ BEGIN
          ${enter("town", "principal-j-a", "stale")};
          RAISE EXCEPTION 'accepted stale snapshot';
        EXCEPTION WHEN raise_exception THEN
          IF SQLERRM <> 'Player admission requires read committed isolation' THEN RAISE; END IF;
        END $$`);
        },
      );
      await expect(
        withClientTransaction(writer, {}, async () => {
          await writer.query(begin);
          throw new Error("interrupted");
        }),
      ).rejects.toThrow("interrupted");
      expect(await state()).toBe("0\n1\n1");
    });
    const request = await db.withMigrator(async (writer) =>
      db.withMigrator(async (joining) => {
        const pid = async (client: typeof writer) =>
          Number(
            ((await client.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number }).pid,
          );
        const [blocker, waiter] = await Promise.all([pid(writer), pid(joining)]);
        let denied!: Promise<unknown>;
        const result = await withClientTransaction(writer, {}, async () => {
          const result = await writer.query(begin);
          denied = expect(
            joining.query(enter("shared", "guest:one", "waiting")),
          ).rejects.toMatchObject({ code: "42501" });
          await expect
            .poll(() => db.truth(`SELECT ${blocker}=ANY(pg_blocking_pids(${waiter}))`))
            .toBe("t");
          return result.rows;
        });
        await denied;
        return result;
      }),
    );
    expect(request).toEqual([{ id: expect.any(String) }]);
    expect(await state()).toBe("1\n0\n0");
    await db.truth(`${owner}
      SELECT clockgrove.undo_visitor_action('tenant-j-a','shared',1)`);
    expect(
      await db.truth(`SELECT count(*) FROM clockgrove.visitor_reviews WHERE reopens=1;
      SELECT revoked_at IS NOT NULL AND banned_at IS NULL FROM clockgrove.world_memberships
        WHERE space_id='suspended'`),
    ).toBe("1\nt");
    const deferred = () => db.truth("SELECT deferred FROM clockgrove.pending_player_erasures");
    expect(await deferred()).toBe("f");
    await db.truth(`INSERT INTO clockgrove.timeline_partitions (tenant_id,world_id,timeline_id,partition_id,space_id,routing_epoch)
        SELECT 'tenant-j-a',w,w,w,w,1 FROM (VALUES ('shared')) AS x(w);
      WITH receipts AS (
        INSERT INTO clockgrove.command_receipts (tenant_id,command_id,request_hash,command_bytes,target_address,
        status,provenance,attribution,action_id,correlation_id,expected,authority_decision_id,committed_at)
        SELECT 'tenant-j-a',w,'','x'::bytea,'{}','committed','attributed',jsonb_build_object('causalRootActionId',w),w,w,'{}',w,now()
          FROM (VALUES ('shared')) AS x(w) RETURNING command_id AS w)
      INSERT INTO clockgrove.authority_decisions
        (tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,action_id,attribution,inputs)
        SELECT 'tenant-j-a',w,w,'allow',w,w,w,jsonb_build_object('causalRootActionId',w),'{}'
          FROM receipts;
      INSERT INTO clockgrove.ingestion_requests
        (tenant_id,world_id,timeline_id,partition_id,space_id,request_id,principal_id,source_sha256,media_type,
         byte_length,privacy_class,authority_mode,target_space_ids,retention,refresh,client_request_key,
         request_hash,state,staged_source,command_id,authority_decision_id)
        SELECT 'tenant-j-a',w,w,w,w,'ingestion:'||repeat(n,64),p,encode(sha256('x'::bytea),'hex'),'text/plain',
          1,'private_cognition','participant-testimony',ARRAY[w],'durable','none',w,repeat(n,64),'requested','x'::bytea,w,w
          FROM (VALUES ('shared','guest:one','1')) AS x(w,p,n);
      INSERT INTO clockgrove.moderation_cases
        (tenant_id,world_id,case_id,kind,principal_id,request_id,source,evidence)
      VALUES ('tenant-j-a','shared','held','provider_block','guest:one','ingestion:'||repeat('1',64),'provider_block','{}');
      INSERT INTO clockgrove.moderation_legal_holds (tenant_id,world_id,case_id,reason,held_until,placed_by)
      VALUES ('tenant-j-a','shared','held','legal_request',now()+interval '1 day','friend')`);
    await db.withMigrator(async (admin) => {
      await admin.query("DELETE FROM clockgrove_management.guest_claims WHERE world_id='town'");
      expect((await admin.query(begin)).rows).toEqual(request);
      expect(await deferred()).toBe("t");
      await db.truth(`UPDATE clockgrove.moderation_legal_holds SET released_at=now(),released_by='friend'
        WHERE case_id='held'`);
      for (const sql of [begin, begin.replace("principal-j-a", "guest:one")]) {
        expect((await admin.query(sql)).rows).toEqual(request);
      }
      expect(await deferred()).toBe("f");
      for (const sql of [
        "UPDATE clockgrove.world_memberships SET revoked_at=NULL WHERE space_id='old'",
        enter("mine", "principal-j-a", "private"),
        enter("town", "guest:one", "guest"),
        enter("shared", "guest:one", "visitor"),
      ])
        await expect(admin.query(sql)).rejects.toMatchObject({ code: "42501" });
      await admin.query(enter("shared", "friend", "friend"));
      await admin.query(enter("other", "principal-j-a", "elsewhere"));
      await admin.query(enter("town", "principal-j-a", "outside", "tenant-j-b"));
      expect(await state()).toBe("1\n0\n0");
      await admin.query("DELETE FROM clockgrove.pending_player_erasures");
      await admin.query(enter("mine", "principal-j-a", "returned"));
    });
  } finally {
    await db.close();
  }
});
