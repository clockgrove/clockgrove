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
    const admit = async () =>
      admitSpaceSpend(await owner.personalDetailsAdmission(member, scope), send, "deployment");
    try {
      expect(await admit()).toEqual({ admitted: true });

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

      await psqlQuery(
        fixture.tools,
        fixture.environment,
        "UPDATE clockgrove.world_memberships SET revoked_at = statement_timestamp() WHERE principal_id = 'principal-a2'",
      );
      const stranger = { ...member, principalId: decodeOpaqueId("principal-a2", "PrincipalId") };
      await expect(owner.personalDetailsAdmission(stranger, scope)).rejects.toMatchObject({
        code: "42501",
      });
    } finally {
      await client.close();
    }
  });
}, 60_000);
