// test-tier: 1
// test-seconds: 2
// test-claim: The runtime erasure request requires verified self and an exact single-player confirmation before family revocation and anonymous billing. Signed issuer sign-out survives retries and clears delivery identity.
// test-reason: Requires real PostgreSQL privileges, transaction-local authentication and the family retirement transaction.

import { withClientTransaction } from "@clockgrove/persistence";
import { Webhook } from "standardwebhooks";
import { expect, it } from "vitest";
import { createTestIssuer } from "../local/test-issuer.js";
import { erasureHooks, sweepErasureWebhooks } from "../src/erasure-webhooks.js";
import { requestPlayerErasure } from "../src/player-erasure.js";
import { composeTrustedIssuers } from "../src/trusted-issuers.js";
import { openJournalDatabase } from "./journal-request.js";

it("requires the signed-in player to confirm their own erasure in exactly one town", async () => {
  const db = await openJournalDatabase(1);
  try {
    await db.truth(`
      INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES
        ('tenant-j-a','owner'),('tenant-j-a','friend'),('tenant-j-a','guest:one'),('tenant-j-a','resident');
      INSERT INTO clockgrove.worlds (tenant_id,world_id,encrypted_player_journal)
        VALUES ('tenant-j-a','garden',true),('tenant-j-a','school',true),('tenant-j-a','farm',true),
          ('tenant-j-a','legacy',false),('tenant-j-a','mixed',true),('tenant-j-a','old-farm',false);
      INSERT INTO clockgrove_birth.kept_worlds (tenant_id,world_id,person_id,guest,town_world_id)
        VALUES ('tenant-j-a','farm','friend',false,'garden'),
          ('tenant-j-a','old-farm','friend',false,'mixed');
      INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id)
        SELECT tenant_id,world_id,world_id FROM clockgrove.worlds WHERE encrypted_player_journal OR world_id='legacy';
      INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT 'tenant-j-a',w,w,'square',p,w||p,p,ARRAY[r],ARRAY['runtime:world-command'],
          '{"version":1,"allowedCategories":["public_scene"]}'::jsonb,now()
        FROM (VALUES ('garden','principal-j-a','world-member'),('garden','owner','owner'),
          ('garden','guest:one','world-member'),('garden','resident','actor'),('garden','friend','world-member'),
          ('legacy','principal-j-a','world-member'),('mixed','principal-j-a','world-member'),
          ('school','principal-j-a','world-member'),('farm','friend','owner'),
          ('farm','principal-j-a','world-member')) members(w,p,r);
    `);
    const client = db.clients[0]!;
    const issuer = await createTestIssuer();
    await db.truth(`
      INSERT INTO clockgrove_management.principals(principal_id) VALUES ('principal-j-a'),('owner');
      INSERT INTO clockgrove_management.identity_links(issuer,subject,external_identity_id,principal_id)
        VALUES ('https://issuer.clockgrove.test','one','identity-one','principal-j-a'),
        ('https://issuer.clockgrove.test','two','identity-two','owner');
    `);
    const verifier = composeTrustedIssuers(
      {
        PROVIDER_ENVIRONMENT: "ci",
        TRUSTED_ISSUERS: JSON.stringify([issuer.setting]),
      },
      async () => undefined,
    );
    const secret = crypto.randomUUID();
    const signed = await issuer.mint("one");
    const url = "https://garden.example/end";
    const hookSecret = "whsec_" + btoa(crypto.randomUUID());
    const settings = {
      TRUSTED_ISSUERS: JSON.stringify([issuer.setting]),
      PROVIDER_ENVIRONMENT: "ci",
      ERASURE_WEBHOOKS: JSON.stringify({ [issuer.issuer]: { url, secret: hookSecret } }),
    };
    const origins = new Set(["https://garden.example"]);
    const hooks = erasureHooks(settings, origins);
    expect(() => erasureHooks(settings, new Set())).toThrow("Invalid erasure webhook settings");
    expect(() => erasureHooks({ ...settings, TRUSTED_ISSUERS: "[]" }, origins)).toThrow(
      "Invalid erasure webhook settings",
    );
    const ask = (credential: string, confirmation?: unknown) =>
      requestPlayerErasure(
        client,
        verifier,
        secret,
        { tenantId: "tenant-j-a", town: "garden" },
        credential,
        confirmation,
        hooks,
      );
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
    for (const world of ["legacy", "mixed"]) {
      await expect(request(player, null, world)).rejects.toMatchObject({ code: "CG066" });
      await expect(request(player, prompt, world)).rejects.toMatchObject({ code: "CG066" });
    }
    await expect(request(player, null, "farm")).rejects.toMatchObject({ code: "CG067" });
    await expect(request("friend", null, "legacy")).rejects.toMatchObject({ code: "42501" });
    expect(await request(player)).toEqual(prompt);
    const question = await ask(signed);
    expect(question).toEqual({ question: prompt.question, proof: expect.any(String) });
    await expect(ask(issuer.mintUnsigned("one"), question)).rejects.toThrow(/Sign in/);
    await expect(ask(await issuer.mint("two"), question)).rejects.toMatchObject({ code: "22023" });
    await expect(ask(signed, { ...question, player: "friend" })).rejects.toThrow(/exact question/);
    await expect(ask(signed, { ...question, question: "yes" })).rejects.toThrow(/exact question/);
    await expect(ask(signed, { ...question, proof: "unsigned" })).rejects.toThrow(/exact question/);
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
        "SELECT count(*) FROM clockgrove.world_memberships WHERE world_id IN ('garden','farm','school','legacy','mixed') AND revoked_at IS NOT NULL",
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
    // A deferred delivery can already hold membership FOR SHARE. Its meter must
    // never wait on the visitor lock that retirement takes before membership.
    expect(
      (
        await db.truth(`BEGIN; ${usage};
      SELECT count(*) FROM pg_locks
      WHERE pid=pg_backend_pid() AND locktype='advisory'
        AND (classid::bigint << 32 | objid::bigint) =
          hashtextextended(jsonb_build_array('tenant-j-a','garden','owner')::text,3395);
      COMMIT;`)
      )
        .split("\n")
        .at(-2),
    ).toBe("0");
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
    const lease = "SELECT clockgrove.lease_erasure_delivery() AS work";
    expect((await client.query(lease)).rows).toEqual([{ work: null }]);
    const pending = await ask(signed, question);
    expect(await ask(signed, question)).toEqual(pending);
    expect(pending).toEqual({ pending: expect.any(String) });
    expect(await request(player, prompt)).toEqual(pending);
    expect(
      await db.truth(
        "SELECT string_agg(world_id,',' ORDER BY world_id) FROM clockgrove.world_memberships WHERE principal_id='principal-j-a' AND revoked_at IS NOT NULL",
      ),
    ).toBe("farm,garden");
    const attempts: string[] = [];
    const sweep = () =>
      sweepErasureWebhooks(client, hooks, async (post) => {
        expect(post.url).toBe(url);
        expect(new Webhook(hookSecret).verify(post.body, post.headers)).toEqual({
          type: "player.access-ended",
          tenantId: "tenant-j-a",
          worldId: "garden",
          requestId: pending.pending,
          issuer: issuer.issuer,
          subject: "one",
        });
        attempts.push(post.headers["webhook-id"]!);
        return { status: attempts.length === 1 ? 503 : 204, body: "" };
      });
    const retained = () =>
      db.truth(`SELECT count(*) FROM clockgrove.pending_player_erasures
      WHERE delivery_subject IS NOT NULL OR delivery_issuer IS NOT NULL
      OR delivery_due IS NOT NULL OR delivery_lease IS NOT NULL`);
    await sweep();
    expect(await retained()).toBe("1");
    expect((await client.query(lease)).rows).toEqual([{ work: null }]);
    const due =
      "UPDATE clockgrove.pending_player_erasures SET delivery_due=now() WHERE delivery_subject IS NOT NULL";
    await db.truth(due);
    // A crash between leasing and posting leaves no acknowledgement.
    const abandoned = (await client.query(lease)).rows[0] as { work: { lease: string } };
    await db.truth(due);
    expect(
      (
        await client.query("SELECT clockgrove.ack_erasure_delivery($1,$2) AS ok", [
          pending.pending,
          abandoned.work.lease,
        ])
      ).rows,
    ).toEqual([{ ok: false }]);
    await sweep();
    expect(await ask(signed, question)).toEqual(pending);
    await sweep();
    expect(attempts).toEqual(Array(2).fill("access-ended-" + pending.pending));
    expect(await retained()).toBe("0");
    await db.truth(`INSERT INTO clockgrove.usage_admission_hooks
      (tenant_id,world_id,timeline_id,space_id,principal_id,hook_id,url)
      VALUES ('tenant-j-a','garden','garden','square','owner','limit','https://limits.example/ask')`);
    const ownerPrompt = await request("owner");
    expect(await request("owner", ownerPrompt)).toEqual({ pending: expect.any(String) });
    expect(
      await db.truth(
        "SELECT principal_id FROM clockgrove.world_memberships WHERE world_id='garden' AND revoked_at IS NOT NULL ORDER BY principal_id",
      ),
    ).toBe("owner\nprincipal-j-a");
    expect(await retained()).toBe("0");
    await withClientTransaction(
      client,
      {
        settings: {
          "app.tenant_id": "tenant-j-a",
          "app.principal_id": "friend",
          "app.caller_kind": "person",
          "app.authentication_method": "issuer-token",
        },
      },
      async () => {
        const result = await client.query(`SELECT decision,cause,hook_url,calls FROM
        clockgrove.admit_space_usage('tenant-j-a','garden','garden','square','media','after')`);
        expect(result.rows).toEqual([
          { decision: "refused", cause: "usage_admission_unavailable", hook_url: null, calls: 0 },
        ]);
      },
    );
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
    const school = (confirmation?: unknown) =>
      requestPlayerErasure(
        client,
        verifier,
        secret,
        { tenantId: "tenant-j-a", town: "school" },
        signed,
        confirmation,
        hooks,
      );
    await school(await school());
    expect(await retained()).toBe("1");
    await db.truth(
      "UPDATE clockgrove.pending_player_erasures SET started_at=now()-interval '24 hours' WHERE world_id='school'",
    );
    await sweep();
    expect(attempts).toHaveLength(2);
    expect(await retained()).toBe("0");
  } finally {
    await db.close();
  }
});
