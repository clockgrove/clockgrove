// test-tier: 1
// test-seconds: 2
// test-claim: Concurrent journal contributions share one destructible key per player and world.
// test-reason: Uses migrated PostgreSQL with runtime RLS and concurrent transactions.
import { ArtifactDecryptionError, type RuntimeAuthorizationContext } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlPlayerJournalKeys,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { openJournalDatabase } from "./journal-request.js";

it("destroys only the selected player's journal key across concurrent contributions", async () => {
  const db = await openJournalDatabase(2);
  try {
    await db.truth(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id)
      VALUES ('tenant-j-a','neighbour');
      INSERT INTO clockgrove.worlds (tenant_id,world_id) VALUES ('tenant-j-a','farm');
      INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id) VALUES ('tenant-j-a','farm','field');
      INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,
        membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT 'tenant-j-a',w,t,'space',p,w||p,p,
        CASE WHEN p='neighbour' THEN ARRAY['world-member','world-guest'] ELSE ARRAY['world-member'] END,ARRAY['runtime:world-command'],
        jsonb_build_object('version',1,'allowedCategories',jsonb_build_array(
          CASE WHEN w='farm' OR p='neighbour' THEN 'public_scene' ELSE 'conversation' END)),statement_timestamp()
      FROM (VALUES ('world-j-a','timeline-j-a','principal-j-a'),('world-j-a','timeline-j-a','neighbour'),
        ('farm','field','principal-j-a')) AS members(w,t,p)`);
    let ring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "fixture",
        keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
      }),
    );
    const player = {
      tenantId: decodeOpaqueId("tenant-j-a", "TenantId"),
      principalId: decodeOpaqueId("principal-j-a", "PrincipalId"),
      worldId: decodeOpaqueId("world-j-a", "WorldId"),
    };
    const neighbour = { ...player, principalId: decodeOpaqueId("neighbour", "PrincipalId") };
    const farm = { ...player, worldId: decodeOpaqueId("farm", "WorldId") };
    const first = decodeOpaqueId("first", "EventId");
    const second = decodeOpaqueId("second", "EventId");
    const words = new TextEncoder().encode("the fern beside the gate");
    const run = <T>(
      who: typeof player,
      operation: (store: PostgreSqlPlayerJournalKeys) => Promise<T>,
      index = 0,
      privateAccess = who === player,
    ) => {
      const client = db.clients[index]!;
      const authorization: RuntimeAuthorizationContext = {
        ...who,
        privacyCeiling: {
          version: 1,
          allowedCategories: privateAccess ? ["conversation"] : ["public_scene"],
        },
      };
      return withClientTransaction(client, { authorization }, () =>
        operation(new PostgreSqlPlayerJournalKeys(client, ring)),
      );
    };
    const [a, b] = await Promise.all([
      run(player, (s) => s.seal(player, first, words)),
      run(player, (s) => s.seal(player, second, words), 1),
    ]);
    expect(Buffer.from(a).includes(words)).toBe(false);
    expect(await run(player, (s) => s.open(player, first, a))).toEqual(words);
    expect(await run(player, (s) => s.open(player, second, b))).toEqual(words);
    await expect(run(player, (s) => s.open(player, second, a))).rejects.toThrow(
      ArtifactDecryptionError,
    );
    expect(await run(neighbour, (s) => s.open(player, first, a))).toBeUndefined();
    expect(await run(player, (s) => s.open(player, first, a), 0, false)).toBeUndefined();
    const other = await run(neighbour, (s) => s.seal(neighbour, first, words));
    const elsewhere = await run(farm, (s) => s.seal(farm, first, words));
    await expect(run(farm, (s) => s.open(farm, first, a))).rejects.toThrow(ArtifactDecryptionError);
    const count = () =>
      db.truth("SELECT count(DISTINCT wrapped_key) FROM clockgrove.player_journal_keys");
    expect(await count()).toBe("3");
    await db.truth(`UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()
      WHERE world_id='world-j-a' AND principal_id='principal-j-a'`);
    expect(await run(player, (s) => s.open(player, first, a))).toBeUndefined();
    expect(await count()).toBe("3");
    await db.truth(`DELETE FROM clockgrove.player_journal_keys WHERE tenant_id='tenant-j-a'
      AND world_id='world-j-a' AND principal_id='principal-j-a'`);
    expect(await run(player, (s) => s.open(player, first, a))).toBeUndefined();
    await expect(run(player, (s) => s.seal(player, first, words))).rejects.toMatchObject({
      code: "42501",
    });
    const current = Buffer.alloc(32, 9).toString("base64url");
    const rotating = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "next",
        keys: { fixture: Buffer.alloc(32, 7).toString("base64url"), next: current },
      }),
    );
    await db.withMigrator(async (client) => {
      const store = new PostgreSqlPlayerJournalKeys(client, rotating);
      for (const scope of [player, neighbour, farm]) {
        expect(await store.rewrap(scope, "fixture")).toBe(scope !== player);
        expect(await store.rewrap(scope, "fixture")).toBe(false);
      }
    });
    expect(
      await db.truth("SELECT count(*) FROM clockgrove.player_journal_keys WHERE kek_id='fixture'"),
    ).toBe("0");
    ring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "next",
        keys: { next: current },
      }),
    );
    const fresh = await run(neighbour, (s) => s.seal(neighbour, second, words));
    expect(await run(neighbour, (s) => s.open(neighbour, second, fresh))).toEqual(words);
    // Restore visibility to distinguish destruction from a hidden key.
    await db.truth(`UPDATE clockgrove.world_memberships SET revoked_at=NULL
      WHERE world_id='world-j-a' AND principal_id='principal-j-a'`);
    expect(await run(player, (s) => s.open(player, second, b))).toBeUndefined();
    expect(await count()).toBe("2");
    expect(await run(neighbour, (s) => s.open(neighbour, first, other))).toEqual(words);
    expect(await run(farm, (s) => s.open(farm, first, elsewhere))).toEqual(words);
  } finally {
    await db.close();
  }
});
