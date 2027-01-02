// test-tier: 1
// test-seconds: 2
// test-claim: One player retirement follows a town claim through kept worlds without crossing towns or tenants.
// test-reason: Requires PostgreSQL roles, row locks, rollback and moderation holds.

import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { openJournalDatabase } from "./journal-request.js";

it("retires both sides of the town claim in owned and shared worlds even after a hold", async () => {
  const db = await openJournalDatabase(1);
  try {
    const retire = (id: string) =>
      `SELECT clockgrove.retire_player_journal('tenant-j-a','town','${id}') AS deferred`;
    await expect(db.clients[0]!.query(retire("principal-j-a"))).rejects.toMatchObject({
      code: "42501",
    });
    await db.truth(`
      INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES
        ('tenant-j-a','guest:one'),('tenant-j-a','friend'),('tenant-j-b','principal-j-a');
      INSERT INTO clockgrove.worlds (tenant_id,world_id,encrypted_player_journal) VALUES
        ('tenant-j-a','town',true),('tenant-j-a','mine',true),('tenant-j-a','shared',true),
        ('tenant-j-a','other',true),('tenant-j-b','town',true);
      INSERT INTO clockgrove_birth.kept_worlds (tenant_id,world_id,person_id,guest,town_world_id) VALUES
        ('tenant-j-a','mine','principal-j-a',false,'town'),('tenant-j-a','shared','friend',false,'town'),
        ('tenant-j-a','world-j-a','principal-j-a',false,'town');
      INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id)
        SELECT tenant_id,world_id,world_id FROM clockgrove.worlds WHERE encrypted_player_journal;
      INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT t,w,w,s,p,s,p,ARRAY['world-member'],ARRAY['runtime:world-command'],
          '{"version":1,"allowedCategories":["public_scene"]}',now()
        FROM (VALUES ('tenant-j-a','town','account','principal-j-a'),('tenant-j-a','town','guest','guest:one'),
          ('tenant-j-a','mine','keeper','principal-j-a'),('tenant-j-a','shared','visitor','guest:one'),
          ('tenant-j-a','shared','friend','friend'),('tenant-j-a','other','elsewhere','principal-j-a'),
          ('tenant-j-b','town','outside','principal-j-a')) AS m(t,w,s,p);
      INSERT INTO clockgrove.player_journal_keys
        SELECT tenant_id,world_id,principal_id,'fixture',decode(repeat('01',61),'hex')
        FROM clockgrove.world_memberships;
      INSERT INTO clockgrove.timeline_partitions (tenant_id,world_id,timeline_id,partition_id,space_id,routing_epoch)
        SELECT 'tenant-j-a',w,w,w,w,1 FROM (VALUES ('town'),('shared')) AS x(w);
      WITH receipts AS (
        INSERT INTO clockgrove.command_receipts (tenant_id,command_id,request_hash,command_bytes,target_address,
        status,provenance,attribution,action_id,correlation_id,expected,authority_decision_id,committed_at)
        SELECT 'tenant-j-a',w,'','x'::bytea,'{}','committed','attributed',jsonb_build_object('causalRootActionId',w),w,w,'{}',w,now()
          FROM (VALUES ('town'),('shared')) AS x(w) RETURNING command_id AS w)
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
          FROM (VALUES ('town','guest:one','1'),('shared','principal-j-a','2')) AS x(w,p,n);
      INSERT INTO clockgrove.moderation_cases
          (tenant_id,world_id,case_id,kind,principal_id,request_id,source,evidence)
        VALUES ('tenant-j-a','town','held','provider_block','guest:one','ingestion:'||repeat('1',64),'provider_block','{}'),
          ('tenant-j-a','shared','clear','provider_block','principal-j-a','ingestion:'||repeat('2',64),'provider_block','{}');
      INSERT INTO clockgrove.moderation_legal_holds (tenant_id,world_id,case_id,reason,held_until,placed_by)
        VALUES ('tenant-j-a','town','held','legal_request',now()+interval '1 day','friend')`);
    const state = () =>
      db.truth(`
      SELECT string_agg(space_id,',' ORDER BY space_id) FROM clockgrove.world_memberships WHERE revoked_at IS NULL
      UNION ALL SELECT string_agg(m.space_id,',' ORDER BY m.space_id) FROM clockgrove.player_journal_keys k
        JOIN clockgrove.world_memberships m USING (tenant_id,world_id,principal_id)
      UNION ALL SELECT string_agg(case_id||'/'||erasure_pending,',' ORDER BY case_id) FROM clockgrove.moderation_cases`);
    const start = "account,elsewhere,friend,guest,keeper,outside,visitor";
    const initial = `${start}\n${start}\nclear/false,held/false`;
    expect(await state()).toBe(initial);
    await db.withMigrator(async (admin) => {
      await db.truth(`DO $$ BEGIN
        PERFORM clockgrove.retire_player_journal('tenant-j-a','town','principal-j-a');
        RAISE EXCEPTION 'accepted unencrypted world';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'A private world does not encrypt player journals. Its owner can recreate it to support erasure.' THEN RAISE; END IF;
      END $$`);
      expect(await state()).toBe(initial);
      await admin.query("DELETE FROM clockgrove_birth.kept_worlds WHERE world_id='world-j-a'");
      // Match claim_guest's town lock. A waiting retirement must resolve
      // both principals from the committed claim, not its opening snapshot.
      await db.withMigrator(async (claimant) => {
        const pid = async (client: typeof admin) =>
          Number(
            ((await client.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number }).pid,
          );
        const [writer, eraser] = await Promise.all([pid(claimant), pid(admin)]);
        let interrupted!: Promise<void>;
        await withClientTransaction(claimant, {}, async () => {
          await claimant.query(
            "SELECT FROM clockgrove.worlds WHERE tenant_id='tenant-j-a' AND world_id='town' FOR SHARE",
          );
          await claimant.query(`INSERT INTO clockgrove_management.guest_claims (tenant_id,world_id,guest_id,account_id,pass_digest)
        VALUES ('tenant-j-a','town','guest:one','principal-j-a','fixture');`);
          interrupted = withClientTransaction(admin, {}, async () => {
            expect((await admin.query(retire("principal-j-a"))).rows).toEqual([{ deferred: true }]);
            throw new Error("interrupted");
          });
          await expect
            .poll(() => db.truth(`SELECT ${writer}=ANY(pg_blocking_pids(${eraser}))`))
            .toBe("t");
        });
        await expect(interrupted).rejects.toThrow("interrupted");
        expect(await state()).toBe(initial);

        // Pause private admission between the BEFORE trigger's lock and
        // the principal FK. Retirement must wait without blocking that FK.
        let retiring!: ReturnType<typeof admin.query>;
        await withClientTransaction(claimant, {}, async () => {
          await claimant.query(
            "SELECT clockgrove.lock_visitor_admission('tenant-j-a','shared','guest:one')",
          );
          retiring = admin.query(retire("principal-j-a"));
          await expect
            .poll(() => db.truth(`SELECT ${writer}=ANY(pg_blocking_pids(${eraser}))`))
            .toBe("t");
          await claimant.query(`SELECT FROM clockgrove.tenant_principals
            WHERE tenant_id='tenant-j-a' AND principal_id='guest:one' FOR KEY SHARE NOWAIT`);
          await claimant.query(`INSERT INTO clockgrove.world_memberships
            (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
            SELECT tenant_id,world_id,timeline_id,'joining',principal_id,'joining',persona_id,roles,grants,privacy_ceiling,now()
            FROM clockgrove.world_memberships WHERE space_id='visitor'`);
        });
        expect((await retiring).rows).toEqual([{ deferred: true }]);
      });
      expect(await state()).toBe("elsewhere,friend,outside\nelsewhere,friend,outside\nheld/true");
      for (const id of ["guest:one", "principal-j-a"]) {
        await withClientTransaction(admin, {}, async () => {
          expect((await admin.query(retire(id))).rows).toEqual([{ deferred: true }]);
          // On retry only the account and guest need admission locks.
          const locks = await admin.query(
            "SELECT count(*)::int AS locks FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory'",
          );
          expect(locks.rows).toEqual([{ locks: 2 }]);
        });
        expect(await state()).toBe("elsewhere,friend,outside\nelsewhere,friend,outside\nheld/true");
      }
    });
  } finally {
    await db.close();
  }
});
