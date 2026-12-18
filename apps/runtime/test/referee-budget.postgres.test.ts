import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  configureReferee,
  type RefereeVisitor,
  reserveRefereeModelCall,
  withAtomicWorldCommands,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("limits concurrent referee reservations to the live world's owner allowance", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, target, route, authorization, identity } = await visitorFixture(fixture);
    const { tenantId, worldId, timelineId } = target;
    const owner = { ...authorization, principalId: decodeOpaqueId("owner", "PrincipalId") };
    const visitor = {
      worldId,
      timelineId,
      spaceId: route.spaceId,
      partitionId: route.partitionId,
      worldMembershipId: identity.worldMembershipId,
      personaId: identity.personaId,
    };
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${tenantId}','owner');
      INSERT INTO clockgrove.worlds(tenant_id,world_id,lifecycle_status) VALUES ('${tenantId}','other','ready');
      INSERT INTO clockgrove.timelines(tenant_id,world_id,timeline_id) VALUES ('${tenantId}','other','other-live');
      INSERT INTO clockgrove.timeline_partitions(tenant_id,world_id,timeline_id,partition_id,space_id)
        VALUES ('${tenantId}','other','other-live','${route.partitionId}','${route.spaceId}');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT '${tenantId}',w,tl,'${route.spaceId}',principal,member,persona,ARRAY[role_name],
          ARRAY['runtime:world-command'],'${JSON.stringify(authorization.privacyCeiling)}'::jsonb,now()
        FROM (VALUES ('${worldId}','${timelineId}','owner','owner-member','owner-persona','owner'),
                     ('other','other-live','reader','reader-member','reader-persona','member'))
          AS memberships(w,tl,principal,member,persona,role_name)`);
    const configure = (
      enabled: boolean,
      limitMicrousd: number,
      who = owner,
      world: string = worldId,
    ) =>
      withClient(fixture.environment, (client) =>
        configureReferee(client, who, world, { enabled, limitMicrousd }),
      );
    const reserve = (cost: number, scope: RefereeVisitor = visitor) =>
      withClient(fixture.environment, (client) =>
        reserveRefereeModelCall(client, authorization, scope, cost),
      );

    expect(await reserve(1)).toBe(false);
    await expect(configure(true, 10, authorization)).rejects.toMatchObject({ code: "42501" });
    await expect(configure(true, 10, owner, "other")).rejects.toMatchObject({ code: "42501" });
    await expect(configure(true, -1)).rejects.toThrow(RangeError);
    await configure(true, 0);
    expect(await reserve(1)).toBe(false);
    await configure(true, 10);
    expect(await reserve(1, { ...visitor, worldId: "other", timelineId: "other-live" })).toBe(
      false,
    );
    expect(await reserve(1, { ...visitor, personaId: "owner-persona" })).toBe(false);
    expect(await reserve(-1)).toBe(false);
    expect(await reserve(0.5)).toBe(false);
    await withClient(fixture.environment, async (client) => {
      await expect(
        withAtomicWorldCommands(client, authorization, (scoped) =>
          reserveRefereeModelCall(scoped, authorization, visitor, 1),
        ),
      ).rejects.toThrow("a referee reservation must commit on its own client");
    });
    expect((await Promise.all([reserve(6), reserve(6)])).sort()).toEqual([false, true]);
    await configure(false, 10);
    expect(await reserve(4)).toBe(false);
    await configure(true, 10);
    expect(await reserve(5)).toBe(false);
    expect(await reserve(4)).toBe(true);
    expect(await reserve(1)).toBe(false);
    await configure(true, 11);
    expect(await reserve(1)).toBe(true);
    await sql(
      "UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE principal_id='owner'",
    );
    await expect(configure(true, 12)).rejects.toMatchObject({ code: "42501" });
  });
}, 30_000);
