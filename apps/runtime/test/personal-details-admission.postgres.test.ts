// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 1.9
// test-claim: The personal-details judge's call outside any turn is admitted, refused by a spent
//   budget, refused by an unanswering hook, and refused to a non-member; a private game's guest is
//   admitted as the world's system principal
import { decodeBrowserScope, decodeOpaqueId, type UsageBudget } from "@clockgrove/contracts";
import { PostgreSqlUsageAdmission } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helpers have no declaration file.
import { applyMigrations, applySqlFile, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { admitSpaceSpend } from "../src/usage-admission.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { connect, type DatabaseFixture } from "./world-fixture.js";

const scope = decodeBrowserScope({
  tenantId: "tenant-a",
  worldId: "world-a",
  timelineId: "timeline-a",
  spaceId: "space-a",
});
const member = {
  tenantId: scope.tenantId,
  principalId: decodeOpaqueId("principal-a", "PrincipalId"),
  privacyCeiling: {
    version: 1 as const,
    allowedCategories: ["public_scene" as const, "operator_evidence" as const],
  },
};
// A private game's guest is no member: the world's system principal asks for them.
const world = { ...member, principalId: decodeOpaqueId("system:world:world-a", "PrincipalId") };
const playerCalls: UsageBudget = {
  scope: "player",
  category: "model_call",
  quantity: "calls",
  period: "total",
  limit: 0,
};

it("asks the space's budgets and hook before the personal-details judge's call, outside any turn", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    await applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
    await psqlQuery(
      fixture.tools,
      fixture.environment,
      `UPDATE clockgrove.world_memberships
          SET roles = ARRAY['owner'], grants = grants || ARRAY['runtime:world-inspect', 'runtime:world-operate'],
              privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'
        WHERE principal_id = 'principal-a'`,
    );
    const client = connect(fixture.environment);
    const owner = new PostgreSqlCommandOwner(client);
    const usage = new PostgreSqlUsageAdmission(client);
    const posted: string[] = [];
    const send = (async (_url: string, init: RequestInit) => {
      posted.push(String(init.body));
      throw new Error("hook down");
    }) as typeof fetch;
    const admit = async (call = "personal-details:any", caller = member) =>
      admitSpaceSpend(
        await owner.personalDetailsAdmission(caller, scope, call),
        send,
        "deployment",
      );
    const settle = (
      call: string,
      calls: 0 | 1,
      inputTokens = 0,
      outputTokens = 0,
      caller = member,
    ) =>
      owner.settlePersonalDetailsUsage(caller, scope, call, { calls, inputTokens, outputTokens });
    const worldTally = async () =>
      (
        await psqlQuery(
          fixture.tools,
          fixture.environment,
          "SELECT calls || ',' || input_tokens || ',' || output_tokens FROM clockgrove.usage_tallies WHERE scope = 'world' AND category = 'model_call'",
        )
      ).trim();
    try {
      expect(await admit("c1")).toEqual({ admitted: true });
      // A session's budget does not apply to a call outside any session.
      await usage.setBudget(member, scope, { ...playerCalls, scope: "session" });
      expect(await admit("c2")).toEqual({ admitted: true });
      await usage.setBudget(member, scope, { ...playerCalls, scope: "session", limit: null });
      await settle("c1", 0);
      await settle("c2", 0);

      // An admitted call holds the world's one call until it settles, then counts with its tokens.
      await usage.setBudget(member, scope, { ...playerCalls, scope: "world", limit: 1 });
      expect(await admit("c3")).toEqual({ admitted: true });
      expect(await admit("c4")).toEqual({ admitted: false, cause: "usage_budget_exhausted" });
      await settle("c3", 1, 120, 4);
      await settle("c3", 1, 120, 4);
      expect(await worldTally()).toBe("1,120,4");
      expect(await admit("c5")).toEqual({ admitted: false, cause: "usage_budget_exhausted" });
      expect(await admit("g1", world)).toEqual({
        admitted: false,
        cause: "usage_budget_exhausted",
      });
      await usage.setBudget(member, scope, { ...playerCalls, scope: "world", limit: null });
      expect(await admit("g2", world)).toEqual({ admitted: true });
      await settle("g2", 0, 0, 0, world);

      // An abandoned call's reservation, once expired, is swept by the world's next admission.
      expect(await admit("a1", world)).toEqual({ admitted: true });
      const held = async () =>
        (
          await psqlQuery(
            fixture.tools,
            fixture.environment,
            "SELECT count(*) FROM clockgrove.usage_reservations WHERE source = 'personal_details'",
          )
        ).trim();
      await psqlQuery(
        fixture.tools,
        fixture.environment,
        "UPDATE clockgrove.usage_reservations SET expires_at = statement_timestamp() - interval '1 second' WHERE source = 'personal_details'",
      );
      expect(await held()).toBe("1");
      expect(await admit("a2", world)).toEqual({ admitted: true });
      expect(await held()).toBe("1");
      await settle("a2", 0, 0, 0, world);
      expect(await held()).toBe("0");

      await usage.setBudget(member, scope, playerCalls);
      expect(await admit()).toEqual({ admitted: false, cause: "usage_budget_exhausted" });
      await usage.setBudget(member, scope, { ...playerCalls, limit: null });

      await usage.registerHook(
        member,
        scope,
        "https://hooks.example.com/admit",
        "hooks.example.com",
      );
      expect(await admit()).toEqual({ admitted: false, cause: "usage_admission_unavailable" });
      expect(posted.map((body) => JSON.parse(body))).toEqual([
        {
          type: "usage.admission",
          admission: {
            category: "model_call",
            source: "personal_details",
            resource: null,
            worldId: "world-a",
            timelineId: "timeline-a",
            spaceId: "space-a",
            principalId: "principal-a",
            personaId: "persona-a",
            actorId: null,
            sessionId: null,
            runId: null,
          },
        },
      ]);
      posted.length = 0;
      expect(await admit("g3", world)).toEqual({
        admitted: false,
        cause: "usage_admission_unavailable",
      });
      expect(JSON.parse(posted[0] ?? "{}").admission).toMatchObject({
        principalId: "system:world:world-a",
        personaId: null,
      });

      await psqlQuery(
        fixture.tools,
        fixture.environment,
        "UPDATE clockgrove.world_memberships SET revoked_at = statement_timestamp() WHERE principal_id = 'principal-a2'",
      );
      const stranger = { ...member, principalId: decodeOpaqueId("principal-a2", "PrincipalId") };
      await expect(owner.personalDetailsAdmission(stranger, scope, "c6")).rejects.toMatchObject({
        code: "42501",
      });
    } finally {
      await client.close();
    }
  });
}, 60_000);
