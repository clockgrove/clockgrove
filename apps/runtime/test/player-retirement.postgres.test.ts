// test-tier: 1
// test-seconds: 2
// test-claim: Journal retirement refuses unencrypted worlds atomically and serializes key use with revocation.
// test-reason: Requires concurrent PostgreSQL transactions under different roles and real RLS.

import { decodeOpaqueId } from "@clockgrove/contracts";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { openJournalDatabase } from "./journal-request.js";

it("rolls back a mixed-world request and drains writers before destroying the player's key", async () => {
  const db = await openJournalDatabase(1);
  try {
    const runtime = db.clients[0]!;
    const run = <T>(work: () => Promise<T>) =>
      withClientTransaction(
        runtime,
        {
          authorization: {
            tenantId: decodeOpaqueId("tenant-j-a", "TenantId"),
            principalId: decodeOpaqueId("principal-j-a", "PrincipalId"),
            privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
          },
        },
        work,
      );
    const retire =
      "SELECT clockgrove.retire_player_journal('tenant-j-a','town','principal-j-a') AS deferred";
    const insert = `INSERT INTO clockgrove.player_journal_keys VALUES
      ('tenant-j-a','town','principal-j-a','fixture',decode(repeat('01',61),'hex'))`;
    const birth =
      "INSERT INTO clockgrove.worlds (tenant_id,world_id,encrypted_player_journal) VALUES ('tenant-j-a','town',true)";
    await expect(run(() => runtime.query(birth))).rejects.toMatchObject({ code: "42501" });
    await expect(run(() => runtime.query(retire))).rejects.toMatchObject({ code: "42501" });
    await db.withMigrator(async (admin) => {
      await admin.query(birth);
      await expect(
        admin.query(
          "UPDATE clockgrove.worlds SET encrypted_player_journal=true WHERE world_id='world-j-a'",
        ),
      ).rejects.toMatchObject({ code: "P0001" });
      await db.truth(`INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('tenant-j-a','friend');
        INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id) VALUES ('tenant-j-a','town','live');
        INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,
          membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT 'tenant-j-a',w,t,s,p,s||p,p,ARRAY['world-member'],ARRAY['runtime:world-command'],
          '{"version":1,"allowedCategories":["public_scene"]}',statement_timestamp()+delay
        FROM (VALUES ('town','live','now','principal-j-a',interval '0'),
          ('town','live','future','principal-j-a',interval '1 day'),
          ('town','live','here','friend',interval '0'),
          ('world-j-a','timeline-j-a','old','principal-j-a',interval '0')) AS m(w,t,s,p,delay);
        INSERT INTO clockgrove.player_journal_keys VALUES
          ('tenant-j-a','town','friend','fixture',decode(repeat('02',61),'hex')),
          ('tenant-j-a','world-j-a','principal-j-a','fixture',decode(repeat('03',61),'hex'))`);
      const state = () =>
        db.truth(`SELECT string_agg(space_id,',' ORDER BY space_id) FROM clockgrove.world_memberships WHERE revoked_at IS NULL
        UNION ALL SELECT string_agg(world_id||'/'||principal_id,',' ORDER BY world_id,principal_id) FROM clockgrove.player_journal_keys`);
      await run(() => runtime.query(insert));
      const initial = "future,here,now,old\ntown/friend,town/principal-j-a,world-j-a/principal-j-a";
      expect(await state()).toBe(initial);
      await db.truth(`DO $$ BEGIN
        PERFORM clockgrove.retire_player_journal('tenant-j-a','town','principal-j-a');
        PERFORM clockgrove.retire_player_journal('tenant-j-a','world-j-a','principal-j-a');
        RAISE EXCEPTION 'unencrypted world accepted';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'This world does not encrypt player journals. Its owner can recreate it to support erasure.' THEN RAISE; END IF;
      END $$`);
      expect(await state()).toBe(initial);
      await admin.query(
        "DELETE FROM clockgrove.player_journal_keys WHERE world_id='town' AND principal_id='principal-j-a'",
      );
      const pid = async (client: PostgreSqlClient) =>
        Number(
          ((await client.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number }).pid,
        );
      const [writer, eraser] = await Promise.all([pid(runtime), pid(admin)]);
      const blocked = (waiter: number, holder: number) =>
        expect.poll(() => db.truth(`SELECT ${holder}=ANY(pg_blocking_pids(${waiter}))`)).toBe("t");
      const done = [{ deferred: false }];
      let retiring!: ReturnType<PostgreSqlClient["query"]>;
      await run(async () => {
        await runtime.query(insert);
        retiring = admin.query(retire);
        await blocked(eraser, writer);
        // A command that just sealed next locks the world before it can commit.
        await runtime.query("SELECT FROM clockgrove.worlds WHERE world_id='town' FOR SHARE NOWAIT");
      });
      expect((await retiring).rows).toEqual(done);
      const retired = "here,old\ntown/friend,world-j-a/principal-j-a";
      expect(await state()).toBe(retired);
      expect((await admin.query(retire)).rows).toEqual(done);
      expect(await state()).toBe(retired);

      // A first write queued behind revocation must recheck admission after the wait.
      await admin.query(
        "UPDATE clockgrove.world_memberships SET revoked_at=NULL WHERE space_id='now'",
      );
      let denied!: Promise<unknown>;
      await withClientTransaction(admin, {}, async () => {
        await admin.query(retire);
        denied = expect(run(() => runtime.query(insert))).rejects.toMatchObject({ code: "42501" });
        await blocked(writer, eraser);
      });
      await denied;
      expect(await state()).toBe(retired);
    });
  } finally {
    await db.close();
  }
});
