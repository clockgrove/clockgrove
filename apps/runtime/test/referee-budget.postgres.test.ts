// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 1
// test-claim: Only owners configure world referee limits and concurrent visitors cannot overspend.
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  createModelGateway,
  InMemoryModelBudget,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import {
  configureReferee,
  type RefereeVisitor,
  reserveRefereeModelCall,
  withAtomicWorldCommands,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { dispatchVisitorReferee } from "../src/visitor-referee.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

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

    const alias = {
      alias: "referee",
      policyVersion: "fixture",
      routes: [
        {
          id: "primary",
          provider: "scripted",
          model: "fixture@1",
          credential: null,
          priceUsdPerMTok: { input: 0, output: 5 },
        },
      ],
      maxInputTokens: 4096,
      maxOutputTokens: 64,
      timeouts: { firstByteMs: 1000, idleMs: 1000, totalMs: 3000 },
    } as const;
    const reply = (text: string) =>
      ({ kind: "reply", chunks: [text], inputTokens: 30, outputTokens: 8 }) as const;
    const scripted = new ScriptedModelProvider({
      primary: [reply('{"proposal":{"kind":"mark","grade":2}}'), reply("{}")],
    });
    const gateway = createModelGateway({
      aliases: [alias],
      adapters: { scripted },
      budget: new InMemoryModelBudget(() => 1000),
      accounting: { record: () => undefined },
    });
    const request = {
      alias: alias.alias,
      tenantId,
      worldId,
      principalId: authorization.principalId,
      personaId: visitor.personaId,
      spaceId: visitor.spaceId,
      action: "Pry the drawer",
      tool: "hammer",
      target: "drawer",
    };
    const dispatch = (callId: string, overrides: Partial<typeof request> = {}) =>
      withClient(fixture.environment, (client) =>
        dispatchVisitorReferee(
          client,
          authorization,
          visitor,
          {
            timelineId,
            partitionId: visitor.partitionId,
            request: { ...request, ...overrides, callId },
          },
          { gateway, alias },
        ),
      );
    const insufficientBudget = {
      ok: false,
      code: "referee-budget",
      reason: "The referee has no budget left for this action.",
    };
    // Eleven already spent above. Each full 64-token reply reserves 320.
    await configure(false, 331);
    expect(await dispatch("off")).toEqual({
      ok: false,
      code: "referee-off",
      reason: "The referee is off for this game.",
    });
    await configure(true, 330);
    expect(await dispatch("short")).toEqual(insufficientBudget);
    await configure(true, 331);
    expect(await dispatch("foreign", { worldId: decodeOpaqueId("other", "WorldId") })).toEqual({
      ok: false,
      reason: "This action is outside your current visit.",
    });
    expect(await dispatch("oversized", { target: "x".repeat(4096) })).toEqual({
      ok: false,
      reason: "The referee is unavailable for this action.",
    });
    expect(scripted.calls).toHaveLength(0);
    expect(await dispatch("mark")).toMatchObject({
      ok: true,
      reply: {
        status: "completed",
        value: { proposal: { kind: "mark", grade: 2 } },
        record: {
          callId: "mark",
          costMicrousd: 40,
          attribution: {
            tenantId,
            worldId,
            principalId: "reader",
            personaId: "reader-persona",
            audience: { kind: "space", id: route.spaceId },
          },
          attempts: [{ model: "fixture@1", inputTokens: 30, outputTokens: 8 }],
        },
      },
    });
    expect(await dispatch("spent")).toEqual(insufficientBudget);
    expect(scripted.calls).toHaveLength(1);
    await configure(true, 651);
    expect(await dispatch("invalid")).toMatchObject({
      ok: true,
      reply: {
        status: "failed",
        code: "invalid_output",
        record: { callId: "invalid", costMicrousd: 40 },
      },
    });
    expect(scripted.calls).toHaveLength(2);
    await sql(
      "UPDATE clockgrove.world_memberships SET revoked_at=now() WHERE principal_id='owner'",
    );
    await expect(configure(true, 12)).rejects.toMatchObject({ code: "42501" });
  });
}, 30_000);

it("lets only a live world owner configure the referee through the Worker", async () => {
  await runNativeWorldOwnerJourney("fixture+visitors", async (owner) => {
    const set = (enabled: boolean, limitMicrousd: number) =>
      owner.request("/v1/runtime/usage/referee", {
        version: 1,
        ...owner.scope,
        enabled,
        limitMicrousd,
      });
    await owner.sql(`UPDATE clockgrove.world_memberships SET roles=ARRAY['member'],
      grants=ARRAY['runtime:world-inspect','runtime:world-operate'],
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'
      WHERE principal_id='principal-runtime'`);
    expect((await set(true, 70)).status).toBe(403);
    expect(await owner.sql("SELECT count(*) FROM clockgrove.referee_budgets")).toBe("0");
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET roles=ARRAY['owner'] WHERE principal_id='principal-runtime'",
    );
    expect((await set(true, -1)).status).toBe(400);
    expect((await set(true, 70)).body).toEqual({ enabled: true, limitMicrousd: 70 });
    expect((await set(false, 10)).body).toEqual({ enabled: false, limitMicrousd: 10 });
    expect(
      await owner.sql("SELECT limit_microusd FROM clockgrove.referee_budgets WHERE NOT enabled"),
    ).toBe("10");
    expect(
      await owner.sql(`SELECT count(*) FROM clockgrove.inspector_accesses
      WHERE subject='usage-budget' AND entry_id='referee' AND reason_code='served'`),
    ).toBe("2");

    // Exhaust the access window between admission and the served audit, as a competing request can.
    await owner.sql(`CREATE FUNCTION public.exhaust_access_window() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO clockgrove.inspector_accesses
          (tenant_id,principal_id,world_id,timeline_id,space_id,decision,reason_code,subject,entry_id)
        SELECT tenant_id,principal_id,world_id,timeline_id,space_id,'allow','served','usage-budget','other'
        FROM (SELECT * FROM clockgrove.inspector_accesses WHERE entry_id='referee' LIMIT 1) a,
          generate_series(1,300 - (SELECT count(*) FROM clockgrove.inspector_accesses
            WHERE principal_id='principal-runtime'));
        RETURN NEW;
      END $$;
      CREATE TRIGGER exhaust_window AFTER UPDATE ON clockgrove.referee_budgets
      FOR EACH ROW EXECUTE FUNCTION public.exhaust_access_window()`);
    expect((await set(true, 80)).status).toBe(429);
    expect(
      await owner.sql("SELECT limit_microusd FROM clockgrove.referee_budgets WHERE NOT enabled"),
    ).toBe("10");
  });
});
