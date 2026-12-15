import { readFile } from "node:fs/promises";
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
    // Each request's authority connections and the statements sent on them, confirms included.
    let connections = new Set<HyperdrivePostgreSqlClient>();
    let statements = 0;
    const observer = vi
      .spyOn(HyperdrivePostgreSqlClient.prototype, "query")
      .mockImplementation(async function (this: HyperdrivePostgreSqlClient, sql, values) {
        connections.add(this);
        statements += 1;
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
        connections = new Set();
        statements = 0;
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
        // One Management read maps the token to its link and principal, then the workspace and
        // World reads run together: three connections of BEGIN READ ONLY, one set_config, the
        // read, COMMIT and the confirming SELECT 1.
        expect([connections.size, statements]).toEqual([3, 15]);
      }
      expect(observed).toEqual([
        "correlation-inspector",
        "correlation-inspector",
        "correlation-operator",
        "correlation-operator",
      ]);
      // The link read's principal serves only the mapping that follows it: an identity verified
      // another way (a connection ticket's) is mapped from Management afresh, so a revoked
      // principal is refused there, as a revoked link is at the token's own read.
      const request = new Request("http://runtime.test", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          tenantId: "tenant-runtime",
          worldId: "world-runtime",
          timelineId: "timeline-runtime",
          spaceId: "space-runtime",
        }),
      });
      const { identity, scope } = await authenticator.identify(request.clone());
      await truth("UPDATE clockgrove_management.principals SET revoked_at = now()");
      await expect(authenticator.identifyVerified(request, identity, scope)).rejects.toMatchObject({
        name: "TokenRefusedError",
        reason: "unmapped-identity",
      });
      await expect(authenticator.identify(request.clone())).rejects.toMatchObject({
        name: "TokenRefusedError",
        reason: "unmapped-identity",
      });
    } finally {
      observer.mockRestore();
    }
  });
});
