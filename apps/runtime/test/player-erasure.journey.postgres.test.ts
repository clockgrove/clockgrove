// test-tier: 1
// test-seconds: 2
// test-claim: The privileged erasure request rechecks self or town ownership and an exact single-player confirmation before family revocation.
// test-reason: Requires real PostgreSQL privileges, transaction-local authentication and the family retirement transaction.

import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { openJournalDatabase } from "./journal-request.js";

it("requires the signed-in player or a current town owner to confirm exactly one player and town", async () => {
  const db = await openJournalDatabase(1);
  try {
    await db.truth(`
      INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES
        ('tenant-j-a','owner'),('tenant-j-a','friend'),('tenant-j-a','guest:one');
      INSERT INTO clockgrove.worlds (tenant_id,world_id,encrypted_player_journal)
        VALUES ('tenant-j-a','garden',true),('tenant-j-a','school',true),('tenant-j-a','farm',true);
      INSERT INTO clockgrove_birth.kept_worlds (tenant_id,world_id,person_id,guest,town_world_id)
        VALUES ('tenant-j-a','farm','friend',false,'garden');
      INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id)
        SELECT tenant_id,world_id,world_id FROM clockgrove.worlds WHERE encrypted_player_journal;
      INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT 'tenant-j-a',w,w,'square',p,w||p,p,ARRAY[r],ARRAY['runtime:world-command'],
          '{"version":1,"allowedCategories":["public_scene"]}'::jsonb,now()
        FROM (VALUES ('garden','principal-j-a','world-member'),('garden','owner','owner'),
          ('garden','guest:one','world-member'),('garden','friend','world-member'),
          ('school','principal-j-a','world-member'),('farm','friend','owner'),
          ('farm','principal-j-a','world-member')) members(w,p,r);
    `);
    const sql = "SELECT clockgrove.request_player_erasure('tenant-j-a',$1,$2,$3) AS result";
    const player = "principal-j-a";
    const prompt = {
      worldId: "garden",
      playerId: player,
      question: "Erase this player from garden and its private worlds?",
    };
    const request = (
      caller: string,
      subject: string,
      confirmation: unknown = null,
      town = "garden",
      method = "issuer-token",
    ) =>
      db.withMigrator((client) =>
        withClientTransaction(client, {}, async () => {
          await client.query(
            `SELECT set_config('app.tenant_id','tenant-j-a',true), set_config('app.principal_id',$1,true),
          set_config('app.caller_kind','person',true),set_config('app.authentication_method',$2,true)`,
            [caller, method],
          );
          const result = await client.query(sql, [
            town,
            subject,
            confirmation === null ? null : JSON.stringify(confirmation),
          ]);
          return (result.rows[0] as { result: unknown }).result;
        }),
      );
    await expect(db.clients[0]!.query(sql, ["garden", player, null])).rejects.toMatchObject({
      code: "42501",
    });
    expect(await request(player, player)).toEqual(prompt);
    expect(await request("owner", player)).toEqual(prompt);
    for (const [caller, subject] of [
      ["friend", player],
      ["guest:one", "guest:one"],
      ["owner", "unknown"],
      [player, "friend"],
    ] as const) {
      await expect(request(caller, subject, prompt)).rejects.toMatchObject({ code: "42501" });
    }
    await expect(request(player, player, prompt, "garden", "")).rejects.toMatchObject({
      code: "42501",
    });
    await expect(request(player, player, prompt, "school")).rejects.toMatchObject({
      code: "22023",
    });
    await expect(request("owner", "friend", prompt)).rejects.toMatchObject({ code: "22023" });
    await expect(
      request("owner", player, { ...prompt, players: [player, "friend"] }),
    ).rejects.toMatchObject({ code: "22023" });
    await db.truth(
      "UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE principal_id='owner'",
    );
    await expect(request("owner", player, prompt)).rejects.toMatchObject({ code: "42501" });
    expect(await db.truth("SELECT count(*) FROM clockgrove.pending_player_erasures")).toBe("0");
    const pending = await request(player, player, prompt);
    expect(pending).toEqual({ pending: expect.any(String) });
    expect(await request(player, player, prompt)).toEqual(pending);
    expect(
      await db.truth(
        "SELECT string_agg(world_id,',' ORDER BY world_id) FROM clockgrove.world_memberships WHERE principal_id='principal-j-a' AND revoked_at IS NOT NULL",
      ),
    ).toBe("farm,garden");
    await db.truth(
      "UPDATE clockgrove.world_memberships SET revoked_at=NULL WHERE principal_id='owner'",
    );
    const guest = await request("owner", "guest:one");
    expect(await request("owner", "guest:one", guest)).toEqual({ pending: expect.any(String) });
    expect(
      await db.truth(
        "SELECT principal_id FROM clockgrove.world_memberships WHERE world_id='garden' AND revoked_at IS NOT NULL ORDER BY principal_id",
      ),
    ).toBe("guest:one\nprincipal-j-a");
  } finally {
    await db.close();
  }
});
