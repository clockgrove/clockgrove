// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7
// test-claim: Joined owner looks take one statement cold with a held pack and one warm, two on a stale head, and immediately omit a suspended visitor in a single place, a multi-place world and sealed rounds.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { KeptLooks } from "../src/kept-looks.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { withClient } from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it.each(["two-players", "places", "places-rounds"] as const)(
  "counts the statements of a joined look in %s",
  async (variant) => {
    await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
      const { sql, submit, target, route, identity, authorization } = await visitorFixture(
        fixture,
        variant,
      );
      const { tenantId, worldId, timelineId } = target;
      const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
      const context = constructTrustedExecutionContext({
        version: 1,
        ...scope,
        ...identity,
        ...testPlayerCaller,
        roles: ["member"],
        grants: ["runtime:world-command", "runtime:world-observe"],
        privacyCeiling: authorization.privacyCeiling,
        correlationId: "look",
        requestId: "look",
        codeVersion: "test",
        protocolVersion: 1,
      });
      const other = {
        principalId: decodeOpaqueId("alice", "PrincipalId"),
        worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
        personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
      };
      await sql(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('${tenantId}','alice');
 INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now()
 FROM clockgrove.world_memberships WHERE principal_id='reader'`);
      expect((await submit("join")).outcome).toBe("committed");
      expect((await submit("other", undefined, null, other)).outcome).toBe("committed");
      await fixture.withLoopbackTransport(async (port) => {
        const executions: RoundTrip[] = [];
        const proxy = await distantDatabase(port, {
          delayMs: 0,
          sent: wire([], undefined, executions),
        });
        try {
          await withClient(
            {
              ...fixture.environment,
              PGPORT: String(proxy.port),
              PGPASSWORD: fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
            },
            async (raw) => {
              const owner = new PostgreSqlCommandOwner(raw);
              const kept = new KeptLooks(() => undefined);
              const look = async (...loads: boolean[]) => {
                executions.length = 0;
                const seen = await owner.look(
                  scope,
                  context,
                  kept,
                  true,
                  undefined,
                  ({ unattended }) => {
                    expect(unattended).toBeNull();
                    return undefined;
                  },
                );
                expect(
                  executions.map(({ statement: query }) => [
                    query.includes("visitor_authorized"),
                    query.includes("read_partition_rows"),
                  ]),
                ).toEqual(loads.map((load) => [true, load]));
                return seen;
              };
              const cold = await look(true);
              expect(cold).toMatchObject({ people: [{ id: other.personaId }] });
              expect(await look(false)).toEqual(cold);
              expect(
                (await submit("speak", { text: "Hello" }, null, other, "visitor.say")).outcome,
              ).toBe("committed");
              expect(await look(false, true)).toMatchObject({ people: [{ id: other.personaId }] });
              await sql(`SELECT clockgrove.suspend_visitor('${tenantId}','${worldId}','alice')`);
              const alone = await look(false);
              expect(alone).toMatchObject({ ok: true });
              expect(alone).not.toHaveProperty("people");
            },
          );
        } finally {
          await proxy.close();
        }
      });
    });
  },
);
