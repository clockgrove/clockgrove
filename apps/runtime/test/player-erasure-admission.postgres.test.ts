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
      INSERT INTO clockgrove.player_journal_keys VALUES
        ('tenant-j-a','mine','guest:one','fixture',decode(repeat('01',61),'hex'));
    `);
    const state = () =>
      db.truth(`SELECT count(*) FROM clockgrove.pending_player_erasures;
      SELECT count(*) FROM clockgrove.world_memberships WHERE space_id='old' AND revoked_at IS NULL;
      SELECT count(*) FROM clockgrove.player_journal_keys`);
    await db.withMigrator(async (writer) => {
      await writer.query(`DO $$ BEGIN
        PERFORM clockgrove.begin_player_erasure('tenant-j-a','world-j-a','principal-j-a');
        RAISE EXCEPTION 'accepted legacy world';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'This world predates player erasure. Its owner can recreate it to support erasure.' THEN RAISE; END IF;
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
    await db.withMigrator(async (admin) => {
      await admin.query("DELETE FROM clockgrove_management.guest_claims WHERE world_id='town'");
      for (const sql of [begin, begin.replace("principal-j-a", "guest:one")]) {
        expect((await admin.query(sql)).rows).toEqual(request);
      }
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
