// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2.3
// test-claim: The deploy provisions the fixture world and links its test owner with the owner
//   grants and privacy ceiling once, and leaves them as they are on a redeploy

// The hosted deploy (scripts/ci/deploy.mjs) provisions a world repository's world and its test
// owner's access once, with the engine's own provisioning code, and leaves a database already
// holding them as it is.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { decodeForkRequest } from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { sha256Hex } from "@clockgrove/kernel";
import { PostgreSqlArtifactStore, PostgreSqlTimelineForks } from "@clockgrove/persistence";
import { previewSeedProjection } from "@clockgrove/simulator";
import { expect, test } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { applyMigrations, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import {
  localWorldPrincipalRows,
  OWNER_CEILING,
  OWNER_GRANTS,
  principalRows,
  provisionHostedWorld,
  TEST_OWNER_PRINCIPAL,
} from "../local/hosted-fixture.js";
import { localWorldBirth, localWorldSource } from "../local/world-pack.js";
import { testPlayerCaller } from "./trusted-context.js";
import { type DatabaseFixture, truthOf, withClient } from "./world-fixture.js";

const pack = path.resolve(import.meta.dirname, "../../../worlds/fixture");
const testOwner = { issuer: "https://fixture-test-issuer.example", subject: "fixture-test-owner" };

test("the deploy provisions the world and links its test owner once", async () => {
  const { birth } = await localWorldBirth(await localWorldSource(pack));
  const spaces = birth.spaces.map((space) => space.spaceId).sort();
  await withDisposableDatabase(
    async (
      fixture: DatabaseFixture & {
        withLoopbackTransport<T>(operation: (port: number) => Promise<T>): Promise<T>;
      },
    ) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const rows = async (sql: string) =>
        JSON.parse(
          (
            await psqlQuery(
              fixture.tools,
              fixture.environment,
              `SELECT coalesce(json_agg(r), '[]') FROM (${sql}) r`,
            )
          ).trim(),
        );
      const world = birth.world.worldId;
      const owner = TEST_OWNER_PRINCIPAL;
      // Read with plain SQL, not the provisioning code, so a redeploy that rewrites a row shows.
      const snapshot = async () => ({
        worlds: await rows(`SELECT * FROM clockgrove.worlds WHERE world_id = '${world}'`),
        principals: await rows(
          `SELECT * FROM clockgrove_management.principals WHERE principal_id = '${owner}'`,
        ),
        identityLinks: await rows(
          `SELECT * FROM clockgrove_management.identity_links WHERE principal_id = '${owner}' ORDER BY issuer, subject`,
        ),
        tenantPrincipals: await rows(
          `SELECT * FROM clockgrove.tenant_principals ORDER BY tenant_id, principal_id`,
        ),
        memberships: await rows(
          `SELECT * FROM clockgrove.world_memberships WHERE principal_id = '${owner}' ORDER BY membership_id`,
        ),
        events: await rows(
          `SELECT count(*)::int AS count FROM clockgrove.events WHERE world_id = '${world}'`,
        ),
      });
      await fixture.withLoopbackTransport(async (port) => {
        // The deploy connects as clockgrove_migrator, which bypasses row security.
        const url = new URL(`postgres://clockgrove_admin@127.0.0.1:${port}/${fixture.database}`);
        if (fixture.environment.PGPASSWORD !== undefined)
          url.password = fixture.environment.PGPASSWORD;
        url.searchParams.set("sslmode", "disable");
        url.searchParams.set("options", "-c role=clockgrove_migrator");
        expect(await provisionHostedWorld(pack, url.toString(), testOwner)).toBe("provisioned");
        const provisioned = await snapshot();
        expect(provisioned.events).toEqual([{ count: expect.any(Number) }]);
        expect(provisioned.events[0].count).toBeGreaterThan(0);
        expect(await provisionHostedWorld(pack, url.toString(), testOwner)).toBe("present");
        expect(await snapshot()).toEqual(provisioned);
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
      ).toEqual([{ principal_id: TEST_OWNER_PRINCIPAL }]);
      const memberships = await rows(
        `SELECT world_id, space_id, grants, privacy_ceiling FROM clockgrove.world_memberships WHERE principal_id = '${TEST_OWNER_PRINCIPAL}'`,
      );
      memberships.sort((a: { space_id: string }, b: { space_id: string }) =>
        a.space_id < b.space_id ? -1 : 1,
      );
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
    },
  );
});

test("a link an earlier pack version's deploy left does not pass for this world, and the deploy finishes it", async () => {
  const { birth } = await localWorldBirth(await localWorldSource(pack));
  const world = birth.world.worldId;
  const owner = TEST_OWNER_PRINCIPAL;
  await withDisposableDatabase(
    async (
      fixture: DatabaseFixture & {
        withLoopbackTransport<T>(operation: (port: number) => Promise<T>): Promise<T>;
      },
    ) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const query = (sql: string) => psqlQuery(fixture.tools, fixture.environment, sql);
      const rows = async (sql: string) =>
        JSON.parse((await query(`SELECT coalesce(json_agg(r), '[]') FROM (${sql}) r`)).trim());
      // What a deploy of an earlier pack version (another world id) leaves behind.
      await query(
        `INSERT INTO clockgrove_management.principals VALUES ('${owner}', NULL);
         INSERT INTO clockgrove_management.identity_links VALUES ('${testOwner.issuer}', '${testOwner.subject}', 'identity-test-owner', '${owner}', NULL);`,
      );
      const state = async () => ({
        worlds: await rows(`SELECT world_id FROM clockgrove.worlds WHERE world_id = '${world}'`),
        memberships: await rows(
          `SELECT space_id FROM clockgrove.world_memberships WHERE world_id = '${world}' AND principal_id = '${owner}' ORDER BY space_id`,
        ),
        epochs: await rows(
          `SELECT DISTINCT routing_epoch FROM clockgrove.timeline_partitions WHERE world_id = '${world}'`,
        ),
        links: await rows(
          `SELECT principal_id FROM clockgrove_management.identity_links WHERE issuer = '${testOwner.issuer}' AND subject = '${testOwner.subject}'`,
        ),
      });
      await fixture.withLoopbackTransport(async (port) => {
        const url = new URL(`postgres://clockgrove_admin@127.0.0.1:${port}/${fixture.database}`);
        if (fixture.environment.PGPASSWORD !== undefined)
          url.password = fixture.environment.PGPASSWORD;
        url.searchParams.set("sslmode", "disable");
        url.searchParams.set("options", "-c role=clockgrove_migrator");
        expect(await provisionHostedWorld(pack, url.toString(), testOwner)).toBe("provisioned");
        const provisioned = await state();
        expect(provisioned).toEqual({
          worlds: [{ world_id: world }],
          memberships: birth.spaces
            .map((space) => space.spaceId)
            .sort()
            .map((space_id) => ({ space_id })),
          epochs: [{ routing_epoch: 1 }],
          links: [{ principal_id: owner }],
        });
        // A world stopped after provisioning, before its owner rows, is finished, not reported present.
        await query(
          `DELETE FROM clockgrove.world_memberships WHERE world_id = '${world}' AND principal_id = '${owner}';
           UPDATE clockgrove.timeline_partitions SET routing_epoch = 0 WHERE world_id = '${world}';`,
        );
        expect(await provisionHostedWorld(pack, url.toString(), testOwner)).toBe("provisioned");
        expect(await state()).toEqual(provisioned);
        expect(await provisionHostedWorld(pack, url.toString(), testOwner)).toBe("present");
        expect(await state()).toEqual(provisioned);
      });
    },
  );
});

test("without a test owner the deploy provisions the world alone", async () => {
  const { birth } = await localWorldBirth(await localWorldSource(pack));
  await withDisposableDatabase(
    async (
      fixture: DatabaseFixture & {
        withLoopbackTransport<T>(operation: (port: number) => Promise<T>): Promise<T>;
      },
    ) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const count = async (sql: string) =>
        Number(
          (
            await psqlQuery(fixture.tools, fixture.environment, `SELECT count(*) FROM ${sql}`)
          ).trim(),
        );
      await fixture.withLoopbackTransport(async (port) => {
        const url = new URL(`postgres://clockgrove_admin@127.0.0.1:${port}/${fixture.database}`);
        if (fixture.environment.PGPASSWORD !== undefined)
          url.password = fixture.environment.PGPASSWORD;
        url.searchParams.set("sslmode", "disable");
        url.searchParams.set("options", "-c role=clockgrove_migrator");
        expect(await provisionHostedWorld(pack, url.toString())).toBe("provisioned");
        expect(await provisionHostedWorld(pack, url.toString())).toBe("present");
      });
      expect(await count(`clockgrove.worlds WHERE world_id = '${birth.world.worldId}'`)).toBe(1);
      expect(
        await count(`clockgrove.tenant_principals WHERE principal_id = '${TEST_OWNER_PRINCIPAL}'`),
      ).toBe(0);
      expect(
        await count(
          `clockgrove_management.principals WHERE principal_id = '${TEST_OWNER_PRINCIPAL}'`,
        ),
      ).toBe(0);
    },
  );
});

const migratorUrl = (fixture: DatabaseFixture, port: number) => {
  const url = new URL(`postgres://clockgrove_admin@127.0.0.1:${port}/${fixture.database}`);
  if (fixture.environment.PGPASSWORD !== undefined) url.password = fixture.environment.PGPASSWORD;
  url.searchParams.set("sslmode", "disable");
  url.searchParams.set("options", "-c role=clockgrove_migrator");
  return url.toString();
};

test("only the first staging fixture space authorizes the test owner to fork, including on redeploy", async () => {
  const { birth } = await localWorldBirth(await localWorldSource(pack));
  const { tenantId, worldId, timelineId } = birth.world;
  const first = birth.spaces[0]!.spaceId;
  const owner = TEST_OWNER_PRINCIPAL;
  await withDisposableDatabase(
    async (
      fixture: DatabaseFixture & {
        withLoopbackTransport<T>(operation: (port: number) => Promise<T>): Promise<T>;
      },
    ) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const sql = truthOf(fixture);
      await fixture.withLoopbackTransport(async (port) => {
        const url = migratorUrl(fixture, port);
        await provisionHostedWorld(pack, url, testOwner, "production");
        // The deployed pack currently declares one space. Add a second membership to detect scope leaks.
        await sql(
          principalRows(
            "outside",
            owner,
            testOwner.issuer,
            "outside",
            birth.world,
            ["other"],
            OWNER_GRANTS,
            OWNER_CEILING,
          ),
        );
        await sql(localWorldPrincipalRows("https://local.example", birth.world, [first], false));
        const members = async () =>
          JSON.parse(
            await sql(`SELECT json_agg(m ORDER BY membership_id) FROM (
        SELECT xmin::text, membership_id, principal_id, space_id, persona_id, grants, privacy_ceiling, roles
        FROM clockgrove.world_memberships WHERE principal_id IN ('${owner}', 'principal-runtime')) m`),
          );
        const before = await members();
        for (const row of before) {
          expect(row.grants).not.toContain("runtime:world-author");
          expect(row.privacy_ceiling.allowedCategories).not.toContain("private_cognition");
        }
        expect(await provisionHostedWorld(pack, url, testOwner, "staging")).toBe("provisioned");
        const after = await members();
        expect(await provisionHostedWorld(pack, url, testOwner, "staging")).toBe("present");
        expect(await members()).toEqual(after);
        const fork = async (spaceId: string) => {
          const row = after.find(
            (r: { space_id: string; principal_id: string }) =>
              r.space_id === spaceId && r.principal_id === owner,
          );
          const context = constructTrustedExecutionContext({
            ...testPlayerCaller,
            version: 1,
            tenantId,
            worldId,
            timelineId,
            spaceId,
            principalId: owner,
            worldMembershipId: row.membership_id,
            personaId: row.persona_id,
            roles: row.roles,
            grants: row.grants,
            privacyCeiling: row.privacy_ceiling,
            correlationId: "qualification",
            requestId: "qualification",
            codeVersion: "test",
            protocolVersion: 1,
          });
          return withClient(fixture.environment, (client) =>
            new PostgreSqlTimelineForks(client, {
              artifacts: new PostgreSqlArtifactStore(client),
            }).fork(
              context,
              decodeForkRequest({
                version: 1,
                tenantId,
                worldId,
                parentTimelineId: timelineId,
                forkRequestId: "qualification",
              }),
            ),
          );
        };
        expect(after).toEqual(
          before.map((row: { space_id: string; principal_id: string }) =>
            row.space_id === first && row.principal_id === owner
              ? {
                  ...row,
                  xmin: expect.any(String),
                  grants: [...OWNER_GRANTS, "runtime:world-author"],
                  privacy_ceiling: {
                    version: 1,
                    allowedCategories: [...OWNER_CEILING, "private_cognition"],
                  },
                }
              : row,
          ),
        );
        await expect(fork("other")).rejects.toThrow("forking needs a world membership");
        expect((await fork(first)).branchTimelineId).toBeDefined();
      });
    },
  );
});

test("a redeploy that drops the test owner is refused while the test owner keeps its memberships", async () => {
  await withDisposableDatabase(
    async (
      fixture: DatabaseFixture & {
        withLoopbackTransport<T>(operation: (port: number) => Promise<T>): Promise<T>;
      },
    ) => {
      await applyMigrations(fixture.tools, fixture.environment);
      await fixture.withLoopbackTransport(async (port) => {
        const url = migratorUrl(fixture, port);
        expect(await provisionHostedWorld(pack, url, testOwner)).toBe("provisioned");
        await expect(provisionHostedWorld(pack, url)).rejects.toThrow(
          "the environment declares no test owner, but the test owner principal still holds memberships in this world",
        );
      });
    },
  );
});

test("a pack version bump refuses owner removal and keeps staging grants out of the earlier world", async () => {
  // The same pack at an earlier version: its world's tenant and world ids differ from the current
  // version's, so a check of the current world's rows alone would not see its memberships.
  const scratch = await mkdtemp(path.join(os.tmpdir(), "clockgrove-earlier-pack-"));
  try {
    const earlier = path.join(scratch, "pack");
    await cp(pack, earlier, { recursive: true });
    const manifestFile = path.join(earlier, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
    await writeFile(manifestFile, JSON.stringify({ ...manifest, version: "1.2.0" }));
    // The earlier version seeds its own projection; record it so the copy is a valid pack.
    const preview = await previewSeedProjection(await localWorldSource(earlier), {
      sha256: async (bytes: Uint8Array) => sha256Hex(bytes),
    });
    if (!preview.ok) throw new Error(`earlier pack cannot be seeded: ${preview.error.code}`);
    await writeFile(
      manifestFile,
      JSON.stringify({
        ...manifest,
        version: "1.2.0",
        expectedSeedProjectionHash: preview.value.actual,
      }),
    );
    const birth = async (dir: string) => (await localWorldBirth(await localWorldSource(dir))).birth;
    const [then, now] = await Promise.all([birth(earlier), birth(pack)]);
    expect(then.world.worldId).not.toBe(now.world.worldId);
    await withDisposableDatabase(
      async (
        fixture: DatabaseFixture & {
          withLoopbackTransport<T>(operation: (port: number) => Promise<T>): Promise<T>;
        },
      ) => {
        await applyMigrations(fixture.tools, fixture.environment);
        await fixture.withLoopbackTransport(async (port) => {
          const url = migratorUrl(fixture, port);
          expect(await provisionHostedWorld(earlier, url, testOwner)).toBe("provisioned");
          await expect(provisionHostedWorld(pack, url)).rejects.toThrow(
            "the test owner principal still holds memberships in this world or an earlier version of its pack",
          );
          const sql = truthOf(fixture);
          const membership = async (worldId: string) =>
            JSON.parse(
              await sql(`SELECT to_jsonb(m) || jsonb_build_object('xmin', xmin::text)
                FROM clockgrove.world_memberships m
                WHERE world_id = '${worldId}' AND principal_id = '${TEST_OWNER_PRINCIPAL}'
                  AND space_id = '${now.spaces[0]!.spaceId}'`),
            );
          const before = await membership(then.world.worldId);
          expect(before.grants).toEqual(OWNER_GRANTS);
          expect(before.privacy_ceiling.allowedCategories).toEqual(OWNER_CEILING);
          expect(await provisionHostedWorld(pack, url, testOwner, "staging")).toBe("provisioned");
          const current = await membership(now.world.worldId);
          expect(current.grants).toContain("runtime:world-author");
          expect(current.privacy_ceiling.allowedCategories).toContain("private_cognition");
          expect(await membership(then.world.worldId)).toEqual(before);
          expect(await provisionHostedWorld(pack, url, testOwner, "staging")).toBe("present");
          expect(await membership(then.world.worldId)).toEqual(before);
        });
      },
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("a world born from other content under the same pack id and version is not reported present", async () => {
  const { birth } = await localWorldBirth(await localWorldSource(pack));
  await withDisposableDatabase(
    async (
      fixture: DatabaseFixture & {
        withLoopbackTransport<T>(operation: (port: number) => Promise<T>): Promise<T>;
      },
    ) => {
      await applyMigrations(fixture.tools, fixture.environment);
      await fixture.withLoopbackTransport(async (port) => {
        const url = migratorUrl(fixture, port);
        expect(await provisionHostedWorld(pack, url)).toBe("provisioned");
        // The stored case now records another artifact of the same id and version (written past the
        // guard that keeps a case's identity immutable).
        await psqlQuery(
          fixture.tools,
          fixture.environment,
          `SET session_replication_role = replica;
           UPDATE clockgrove_birth.provisioning_cases
              SET content_hash = repeat('0', 64), request_hash = repeat('1', 64)
            WHERE case_id = 'case-${birth.world.worldId}'`,
        );
        await expect(provisionHostedWorld(pack, url)).rejects.toThrow(
          "was already used for a different request",
        );
      });
    },
  );
});
