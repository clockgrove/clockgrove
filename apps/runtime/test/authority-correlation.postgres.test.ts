// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: Production caller checks carry request correlation and use one wire statement
//   per scoped request or two when inspection identifies before reading the scope.
import { readFile } from "node:fs/promises";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local database helper has no declarations.
} from "../../../scripts/database/lib.mjs";
import { createTestIssuer } from "../local/test-issuer.js";
import type { LocalDatabaseFixture } from "../local/world.js";
import { composeRuntime, type RuntimeEnvironment } from "../src/cloudflare-entry.js";
import { InspectionOutcome } from "../src/inspection-outcomes.js";
import { TrustedRuntimeRequestAuthenticator } from "../src/trusted-composition.js";
import { connect, connectionString, truthOf } from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it("attributes production membership authorization reads to the validated request", async () => {
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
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
    const issuer = await createTestIssuer("https://issuer.clockgrove.test/private-games");
    await truth(`UPDATE clockgrove_management.identity_links SET issuer = '${issuer.issuer}';
      UPDATE clockgrove.world_memberships SET grants = ARRAY['runtime:world-inspect','runtime:world-operate','runtime:world-observe'],
        privacy_ceiling = '{"version":1,"allowedCategories":["operator_evidence","public_scene"]}';
      INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id,kind)
        VALUES ('tenant-runtime','world-runtime','branch:runtime','branch');
      INSERT INTO clockgrove.timeline_partitions (tenant_id,world_id,timeline_id,partition_id,space_id)
        VALUES ('tenant-runtime','world-runtime','branch:runtime','partition-runtime','space-runtime');
      INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,
        persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,'branch:runtime',space_id,principal_id,'membership-branch',
        persona_id,roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships;
      -- Only the physical cut is read. Omit the fork command and its authority decision.
      SET session_replication_role = replica;
      INSERT INTO clockgrove_birth.pack_installations
        (tenant_id,installation_id,case_id,world_id,pack_id,pack_version,content_hash,status)
        VALUES ('tenant-runtime','installation','case','world-runtime','pack','1',repeat('a',64),'installed');
      INSERT INTO clockgrove_birth.pack_artifact_resources
        (tenant_id,pack_id,pack_version,resource_kind,resource_id,resource_version,path,sha256,content)
        SELECT 'tenant-runtime','pack','1','policies','visitor',1,'visitor.json',encode(sha256(bytes),'hex'),bytes
        FROM (SELECT convert_to('{"type":"clockgrove.visitor-policy","sharedGuests":true}', 'UTF8') AS bytes) policy;
      SELECT clockgrove_management.admit_world_guest(
        '${issuer.issuer}','guest','tenant-runtime','world-runtime','timeline-runtime');
      INSERT INTO clockgrove.fork_manifests (tenant_id,world_id,parent_timeline_id,branch_timeline_id,
        fork_request_id,command_id,schema_version,manifest,manifest_hash,barrier_pause_ms,barrier_snapshot,
        physical_members,principal_id,authority_decision_id)
      VALUES ('tenant-runtime','world-runtime','timeline-runtime','branch:runtime','runtime','trusted:fork:runtime',
        1,'{}',repeat('c',64),0,pg_current_snapshot(),
        clockgrove.physical_fork_members('tenant-runtime','world-runtime','timeline-runtime'),'principal-runtime','fork')`);
    await fixture.withLoopbackTransport(async (port) => {
      const trips: RoundTrip[] = [];
      const proxy = await distantDatabase(port, { delayMs: 0, sent: wire(trips) });
      try {
        const connection = (role: string) =>
          connectionString(
            {
              ...fixture.environment,
              PGPORT: String(proxy.port),
              PGPASSWORD: fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
            },
            undefined,
            role,
          );
        const { authentication } = composeRuntime({
          HYPERDRIVE: { connectionString: connection("clockgrove_runtime") },
          MANAGEMENT_DATABASE_URL: connection("clockgrove_management_reader"),
          TRUSTED_ISSUERS: JSON.stringify([issuer.setting]),
          PROVIDER_ENVIRONMENT: "local",
        } as RuntimeEnvironment);
        const authenticator = new TrustedRuntimeRequestAuthenticator(authentication);
        const token = await issuer.mint("local-subject");
        for (const [id, grant, access, timelineId, membership, path] of [
          ["visitor", "runtime:world-observe", "read", "timeline-runtime", "membership-runtime"],
          ["branch", "runtime:world-observe", "read", "branch:runtime", "membership-runtime"],
          [
            "recorded",
            "runtime:world-inspect",
            "recorded-read",
            "branch:runtime",
            "membership-branch",
            "journal",
          ],
          [
            "conversation",
            "runtime:world-observe",
            "conversation",
            "branch:runtime",
            "membership-branch",
          ],
          [
            "inspector",
            "runtime:world-inspect",
            undefined,
            "timeline-runtime",
            "membership-runtime",
            "usage/query",
          ],
          [
            "operator",
            "runtime:world-operate",
            undefined,
            "timeline-runtime",
            "membership-runtime",
          ],
          [
            "callback",
            "runtime:world-inspect",
            "usage-callback",
            "branch:runtime",
            "membership-branch",
            "usage/webhook",
          ],
        ] as const) {
          const correlationId = `correlation-${id}`;
          const request = new Request(`http://runtime.test/v1/runtime/${path ?? id}`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "x-correlation-id": correlationId },
            body: JSON.stringify({
              tenantId: "tenant-runtime",
              worldId: "world-runtime",
              timelineId,
              spaceId: "space-runtime",
              commandId: "command-runtime",
            }),
          });
          const inspection =
            path &&
            InspectionOutcome.forRoute({ path: new URL(request.url).pathname, right: { grant } });
          // Pause the membership read so PostgreSQL can report its transaction-local attribution.
          const lock = connect(fixture.environment, undefined, "clockgrove_admin");
          await lock.query("BEGIN");
          await lock.query("LOCK TABLE clockgrove.world_memberships IN ACCESS EXCLUSIVE MODE");
          trips.length = 0;
          const checked = authenticator
            .identifyWith(request, () => request.json(), inspection)
            .then((identified) => authenticator.authorize(identified, undefined, grant, access));
          try {
            await Promise.race([
              checked.then(() => {
                throw new Error("caller authorized without reading membership");
              }),
              expect
                .poll(() =>
                  truth(`SELECT application_name FROM pg_stat_activity
                  WHERE datname=current_database() AND usename='clockgrove_runtime'
                    AND wait_event_type='Lock' AND query LIKE '%clockgrove.check_caller(%'`),
                )
                .toBe(correlationId),
            ]);
          } finally {
            await lock.close();
          }
          expect(await checked).toMatchObject({ correlationId, worldMembershipId: membership });
          expect(inspection?.principalId).toBe(path ? "principal-runtime" : undefined);
          expect(
            trips.map(({ statement }) => statement),
            id,
          ).toEqual(
            Array(path ? 2 : 1).fill(
              expect.stringMatching(/^SELECT clockgrove\.check_caller\([^;]+\) AS facts$/iu),
            ),
          );
        }
        const request = (body: string) =>
          new Request("http://runtime.test", {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body,
          });
        const scope = {
          tenantId: "tenant-runtime",
          worldId: "world-runtime",
          timelineId: "timeline-runtime",
          spaceId: "space-runtime",
        };
        const scopeBody = JSON.stringify(scope);
        const guestToken = await issuer.mint("guest");
        const checkGuest = async (branch: boolean) => {
          const target = branch ? "branch" : "private-worlds/list";
          const req = new Request(`http://runtime.test/v1/runtime/${target}`, {
            method: "POST",
            headers: { authorization: `Bearer ${guestToken}` },
            body: JSON.stringify({
              ...scope,
              commandId: "guest-read",
              timelineId: branch ? "branch:runtime" : scope.timelineId,
            }),
          });
          const identified = await authenticator.identifyWith(req, () => req.json());
          return authenticator.authorize(
            identified,
            undefined,
            branch ? "runtime:world-observe" : "runtime:private-world-entry",
            "read",
          );
        };
        await checkGuest(false);
        await expect.soft(checkGuest(true)).rejects.toThrow("guest place unavailable");
        await truth(`INSERT INTO clockgrove_management.guest_claims
          (tenant_id,world_id,guest_id,account_id,pass_digest)
          SELECT 'tenant-runtime','world-runtime',principal_id,'principal-runtime',repeat('a',64)
          FROM clockgrove_management.identity_links WHERE subject='guest'`);
        await expect(checkGuest(false)).rejects.toMatchObject({
          name: "TokenRefusedError",
          reason: "guest-signed-in",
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
        await proxy.close();
      }
    });
  });
});
