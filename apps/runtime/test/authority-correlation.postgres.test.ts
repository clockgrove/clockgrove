// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: Production authenticator membership reads carry validated request correlation in
//   PostgreSQL and clear it on commit.
import { readFile } from "node:fs/promises";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it, vi } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local database helper has no declarations.
} from "../../../scripts/database/lib.mjs";
import { createTestIssuer } from "../local/test-issuer.js";
import { composeRuntime, type RuntimeEnvironment } from "../src/cloudflare-entry.js";
import { HyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { TrustedRuntimeRequestAuthenticator } from "../src/trusted-composition.js";
import { connectionString, type DatabaseFixture, truthOf } from "./world-fixture.js";

it("attributes production membership authorization reads to the validated request", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const truth = truthOf(fixture);
    await truth(`
      INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('tenant-runtime', 'test');
      INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('tenant-runtime', 'principal-runtime');
      INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-runtime', 'world-runtime', 'ready');
      INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-runtime', 'world-runtime', 'timeline-runtime');
      INSERT INTO clockgrove.timeline_partitions (tenant_id, world_id, timeline_id, partition_id, space_id, routing_epoch)
        VALUES ('tenant-runtime', 'world-runtime', 'timeline-runtime', 'partition-runtime', 'space-runtime', 7);
    `);
    await truth(
      await readFile(
        new URL("../../../db/fixtures/authentication-readers.sql", import.meta.url),
        "utf8",
      ),
    );
    const issuer = await createTestIssuer();
    await truth(`UPDATE clockgrove_management.identity_links SET issuer = '${issuer.issuer}';
      UPDATE clockgrove.world_memberships SET grants = ARRAY['runtime:world-inspect','runtime:world-operate'];`);
    const connection = (role: string) => connectionString(fixture.environment, undefined, role);
    const { authentication } = composeRuntime({
      HYPERDRIVE: { connectionString: connection("clockgrove_runtime") },
      MANAGEMENT_DATABASE_URL: connection("clockgrove_management_reader"),
      WORLD_AUTHORIZATION_DATABASE_URL: connection("clockgrove_world_reader"),
      TRUSTED_ISSUERS: JSON.stringify([issuer.setting]),
      PROVIDER_ENVIRONMENT: "local",
    } as RuntimeEnvironment);
    const authenticator = new TrustedRuntimeRequestAuthenticator(authentication);
    const token = await issuer.mint("local-subject");
    const query = HyperdrivePostgreSqlClient.prototype.query;
    const observed: string[] = [];
    // Each request's authority connections in the order they sent statements, confirms included.
    let connections: HyperdrivePostgreSqlClient[] = [];
    const observer = vi
      .spyOn(HyperdrivePostgreSqlClient.prototype, "query")
      .mockImplementation(async function (this: HyperdrivePostgreSqlClient, sql, values) {
        connections.push(this);
        const result = await query.call(this, sql, values);
        if (
          sql.includes("FROM clockgrove_management.workspace_memberships") ||
          sql.includes("FROM clockgrove.world_memberships")
        ) {
          const { rows } = await query.call(this, "SELECT pg_backend_pid() AS pid");
          observed.push(
            await truth(
              `SELECT application_name FROM pg_stat_activity WHERE pid = ${(rows[0] as { pid: number }).pid}`,
            ),
          );
        }
        if (sql === "COMMIT") {
          const { rows } = await query.call(this, "SHOW application_name");
          expect(rows).toEqual([{ application_name: "" }]);
        }
        return result;
      });
    try {
      for (const [id, grant] of [
        ["correlation-inspector", "runtime:world-inspect"],
        ["correlation-operator", "runtime:world-operate"],
      ] as const) {
        connections = [];
        const identified = await authenticator.identify(
          new Request("http://runtime.test", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "x-correlation-id": id },
            body: JSON.stringify({
              tenantId: "tenant-runtime",
              worldId: "world-runtime",
              timelineId: "timeline-runtime",
              spaceId: "space-runtime",
              commandId: "command-runtime",
            }),
          }),
        );
        expect((await authenticator.authorize(identified, undefined, grant)).correlationId).toBe(
          id,
        );
        // The link, the principal mapping after the body, the workspace and the World: four
        // connections of BEGIN READ ONLY, one set_config, the read, COMMIT and the confirming
        // SELECT 1, used one at a time so a request never holds two authority connections at once.
        const runs = connections.filter((client, index) => client !== connections[index - 1]);
        expect([new Set(connections).size, runs.length, connections.length]).toEqual([4, 4, 20]);
      }
      expect(observed).toEqual([
        "correlation-inspector",
        "correlation-inspector",
        "correlation-operator",
        "correlation-operator",
      ]);
      const request = (body: string) =>
        new Request("http://runtime.test", {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body,
        });
      const scopeBody = JSON.stringify({
        tenantId: "tenant-runtime",
        worldId: "world-runtime",
        timelineId: "timeline-runtime",
        spaceId: "space-runtime",
      });
      // A connection ticket's identity, verified before the revocation below.
      const ticketIdentity = await authentication.provider.authenticate(token);
      // A principal revoked while the body arrives refuses: the mapping is read after the body.
      await expect(
        authenticator.identifyWith(request(scopeBody), async () => {
          await truth("UPDATE clockgrove_management.principals SET revoked_at = now()");
          return JSON.parse(scopeBody) as unknown;
        }),
      ).rejects.toMatchObject({ name: "TokenRefusedError", reason: "unmapped-identity" });
      // The ticket's identity is mapped afresh too, and refused.
      await expect(
        authenticator.identifyVerified(request(scopeBody), ticketIdentity, {
          tenantId: decodeOpaqueId("tenant-runtime", "TenantId"),
          worldId: decodeOpaqueId("world-runtime", "WorldId"),
          timelineId: decodeOpaqueId("timeline-runtime", "TimelineId"),
          spaceId: decodeOpaqueId("space-runtime", "SpaceId"),
        }),
      ).rejects.toMatchObject({ name: "TokenRefusedError", reason: "unmapped-identity" });
    } finally {
      observer.mockRestore();
    }
  });
});
