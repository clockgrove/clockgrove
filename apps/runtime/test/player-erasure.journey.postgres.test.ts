// test-tier: 1
// test-seconds: 2
// test-claim: The runtime erasure request requires verified self and an exact single-player confirmation before family revocation and anonymous billing.
// test-reason: Requires real PostgreSQL privileges, transaction-local authentication and the family retirement transaction.

import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { openJournalDatabase } from "./journal-request.js";

it("requires the signed-in player to confirm their own erasure in exactly one town", async () => {
  const db = await openJournalDatabase(1);
  try {
    await db.truth(`
      INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES
        ('tenant-j-a','owner'),('tenant-j-a','friend'),('tenant-j-a','guest:one'),('tenant-j-a','resident');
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
          ('garden','guest:one','world-member'),('garden','resident','actor'),('garden','friend','world-member'),
          ('school','principal-j-a','world-member'),('farm','friend','owner'),
          ('farm','principal-j-a','world-member')) members(w,p,r);
    `);
    const client = db.clients[0]!;
    const sql = "SELECT clockgrove.request_player_erasure('tenant-j-a',$1,$2) AS result";
    const player = "principal-j-a";
    const prompt = {
      worldId: "garden",
      binding: "ef2f0a19e0c12ed4580a9a4e8c4c11a845e10bae8c2bb1d876b2119c03b2ce34",
      question: "Erase my data from garden and its private worlds? This cannot be undone.",
    };
    const request = (
      caller: string,
      confirmation: unknown = null,
      town = "garden",
      method = "issuer-token",
      kind = "person",
    ) =>
      withClientTransaction(
        client,
        {
          settings: {
            "app.tenant_id": "tenant-j-a",
            "app.principal_id": caller,
            "app.caller_kind": kind,
            "app.authentication_method": method,
          },
        },
        async () => {
          const result = await client.query(sql, [
            town,
            confirmation === null ? null : JSON.stringify(confirmation),
          ]);
          return (result.rows[0] as { result: unknown }).result;
        },
      );
    for (const operation of [
      "begin_player_erasure",
      "retire_player_journal",
      "erase_player_moderation",
    ]) {
      await expect(
        client.query(`SELECT clockgrove.${operation}('tenant-j-a','garden','principal-j-a')`),
      ).rejects.toMatchObject({
        code: "42501",
      });
    }
    await expect(client.query(sql, ["garden", null])).rejects.toMatchObject({ code: "42501" });
    expect(await request(player)).toEqual(prompt);
    for (const [caller, method, kind] of [
      ["guest:one", "issuer-token", "person"],
      [player, "", "person"],
      [player, "system", "system"],
      [player, "issuer-token", "service"],
    ] as const) {
      await expect(request(caller, prompt, "garden", method, kind)).rejects.toMatchObject({
        code: "42501",
      });
    }
    await expect(request("resident", prompt)).rejects.toMatchObject({ code: "42501" });
    await expect(request(player, prompt, "school")).rejects.toMatchObject({ code: "22023" });
    await expect(request(player, { ...prompt, question: "yes" })).rejects.toMatchObject({
      code: "22023",
    });
    for (const caller of ["owner", "friend"]) {
      await expect(request(caller, prompt)).rejects.toMatchObject({ code: "22023" });
      await expect(request(caller, { ...prompt, playerId: player })).rejects.toMatchObject({
        code: "22023",
      });
    }
    await expect(request(player, { ...prompt, players: [player, "friend"] })).rejects.toMatchObject(
      { code: "22023" },
    );
    expect(
      await db.truth(
        "SELECT count(*) FROM clockgrove.world_memberships WHERE world_id IN ('garden','farm','school') AND revoked_at IS NOT NULL",
      ),
    ).toBe("0");
    expect(await db.truth("SELECT count(*) FROM clockgrove.pending_player_erasures")).toBe("0");
    await db.truth(
      "UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE principal_id='owner'",
    );
    await expect(request("owner", prompt)).rejects.toMatchObject({ code: "22023" });
    await db.truth(
      "UPDATE clockgrove.world_memberships SET revoked_at=NULL WHERE principal_id='owner'",
    );
    const usage = `INSERT INTO clockgrove.usage_events
      (tenant_id,event_id,world_id,timeline_id,space_id,category,source,resource,status,
       principal_id,persona_id,actor_id,session_id,run_id,root_run_id,quantities,occurred_at)
      SELECT 'tenant-j-a','run_step:'||w||p||':1',w,w,'square','model_call','run_step',
        'model','succeeded',p,p,'resident',p,p,p,'{"calls":2}',d::timestamptz
      FROM (VALUES ('garden','principal-j-a','2027-01-01Z'),('farm','principal-j-a','2027-01-02Z'),
        ('school','principal-j-a','2027-01-01Z'),('garden','owner','2027-01-01Z'),
        ('garden','friend','2027-01-01Z')) events(w,p,d)
      ON CONFLICT DO NOTHING`;
    await db.truth(usage);
    const totals = `SELECT coalesce(world_id,'tenant')||'/'||
      coalesce((occurred_at AT TIME ZONE 'UTC')::date::text,'all')||'/'||
      sum((quantities->>'calls')::int) FROM clockgrove.usage_events
      WHERE tenant_id='tenant-j-a' AND resource='model'
      GROUP BY GROUPING SETS ((world_id),((occurred_at AT TIME ZONE 'UTC')::date),())
      ORDER BY 1`;
    const expected =
      "farm/all/2\ngarden/all/6\nschool/all/2\ntenant/2027-01-01/8\ntenant/2027-01-02/2\ntenant/all/10";
    expect(await db.truth(totals)).toBe(expected);
    await expect(db.truth("UPDATE clockgrove.usage_events SET quantities='{}'")).rejects.toThrow(
      /immutable/,
    );
    const pending = await request(player, prompt);
    expect(pending).toEqual({ pending: expect.any(String) });
    expect(await request(player, prompt)).toEqual(pending);
    expect(
      await db.truth(
        "SELECT string_agg(world_id,',' ORDER BY world_id) FROM clockgrove.world_memberships WHERE principal_id='principal-j-a' AND revoked_at IS NOT NULL",
      ),
    ).toBe("farm,garden");
    const ownerPrompt = await request("owner");
    expect(await request("owner", ownerPrompt)).toEqual({ pending: expect.any(String) });
    expect(
      await db.truth(
        "SELECT principal_id FROM clockgrove.world_memberships WHERE world_id='garden' AND revoked_at IS NOT NULL ORDER BY principal_id",
      ),
    ).toBe("owner\nprincipal-j-a");
    await db.truth(usage);
    await db.truth(`INSERT INTO clockgrove.usage_events
      (tenant_id,event_id,world_id,timeline_id,space_id,category,source,resource,status,
       principal_id,persona_id,actor_id,session_id,run_id,root_run_id,quantities,occurred_at)
      VALUES ('tenant-j-a','run_step:late:2','farm','farm','square','model_call','run_step',
        'late','succeeded','principal-j-a','personal','resident','personal','late','late','{"calls":1}',now())`);
    expect(
      await db.truth("SELECT principal_id FROM clockgrove.usage_events WHERE resource='late'"),
    ).toBe("system:anonymous-visitor");
    expect(await db.truth(totals)).toBe(expected);
    expect(
      await db.truth(`SELECT world_id||'/'||principal_id FROM clockgrove.usage_events
      WHERE tenant_id='tenant-j-a' AND resource='model' ORDER BY 1`),
    ).toBe(
      "farm/system:anonymous-visitor\ngarden/friend\ngarden/system:anonymous-visitor\ngarden/system:anonymous-visitor\nschool/principal-j-a",
    );
    expect(
      await db.truth(`SELECT count(*) FROM clockgrove.usage_events e
      WHERE principal_id='system:anonymous-visitor' AND
      (session_id<>principal_id OR persona_id IS NOT NULL OR run_id IS NOT NULL OR root_run_id IS NOT NULL
      OR event_id !~ '^run_step:[a-f0-9]{64}$')`),
    ).toBe("0");
  } finally {
    await db.close();
  }
});
