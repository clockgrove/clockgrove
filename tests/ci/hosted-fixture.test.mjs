// The hosted deploy (scripts/ci/deploy.mjs) provisions the fixture world and its test owner's access
// once, with the engine's own provisioning code, and leaves a database already holding them as it is.
import { expect, test } from "vitest";
import {
  FIXTURE_PACK,
  FIXTURE_TEST_OWNER_PRINCIPAL,
  localWorldBirth,
  localWorldSource,
  OWNER_GRANTS,
  provisionHostedFixtureWorld,
} from "../../apps/runtime/local/hosted-fixture.ts";
import { applyMigrations, psqlQuery, withDisposableDatabase } from "../../scripts/database/lib.mjs";

const testOwner = { issuer: "https://fixture-test-issuer.example", subject: "fixture-test-owner" };

test("the deploy provisions the fixture world and links its test owner once", async () => {
  const { birth } = await localWorldBirth(await localWorldSource(FIXTURE_PACK));
  const spaces = birth.spaces.map((space) => space.spaceId).sort();
  await withDisposableDatabase(async (fixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const rows = async (sql) =>
      JSON.parse(
        (
          await psqlQuery(
            fixture.tools,
            fixture.environment,
            `SELECT coalesce(json_agg(r), '[]') FROM (${sql}) r`,
          )
        ).trim(),
      );
    await fixture.withLoopbackTransport(async (port) => {
      // The deploy connects as clockgrove_migrator, which bypasses row security.
      const url = new URL(`postgres://clockgrove_admin@127.0.0.1:${port}/${fixture.database}`);
      if (fixture.environment.PGPASSWORD !== undefined)
        url.password = fixture.environment.PGPASSWORD;
      url.searchParams.set("sslmode", "disable");
      url.searchParams.set("options", "-c role=clockgrove_migrator");
      expect(await provisionHostedFixtureWorld(url.toString(), testOwner)).toBe("provisioned");
      expect(await provisionHostedFixtureWorld(url.toString(), testOwner)).toBe("present");
    });
    expect(
      await rows(
        `SELECT world_id FROM clockgrove.worlds WHERE world_id = '${birth.world.worldId}'`,
      ),
    ).toEqual([{ world_id: birth.world.worldId }]);
    expect(
      await rows(
        `SELECT principal_id FROM clockgrove_management.identity_links WHERE issuer = '${testOwner.issuer}' AND subject = '${testOwner.subject}'`,
      ),
    ).toEqual([{ principal_id: FIXTURE_TEST_OWNER_PRINCIPAL }]);
    const memberships = await rows(
      `SELECT world_id, space_id, grants, privacy_ceiling FROM clockgrove.world_memberships WHERE principal_id = '${FIXTURE_TEST_OWNER_PRINCIPAL}'`,
    );
    memberships.sort((a, b) => (a.space_id < b.space_id ? -1 : 1));
    expect(memberships).toEqual(
      spaces.map((spaceId) => ({
        world_id: birth.world.worldId,
        space_id: spaceId,
        grants: OWNER_GRANTS,
        privacy_ceiling: {
          version: 1,
          allowedCategories: ["public_scene", "operator_evidence", "conversation"],
        },
      })),
    );
  });
});
