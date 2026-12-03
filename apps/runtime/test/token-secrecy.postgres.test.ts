// Issue 669: no token or connection ticket is stored, journaled or logged. Every kind of request
// that carries one runs through the composed runtime, then every row of every table and every
// console line is searched for it.
import { readFile } from "node:fs/promises";
import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  IDENTITY_LINK_ROUTE,
} from "@clockgrove/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyMigrations,
  psql,
  psqlQuery,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { createTestIssuer } from "../local/test-issuer.js";
import {
  composeRuntime,
  injectRuntimeComposition,
  type RuntimeEnvironment,
} from "../src/cloudflare-entry.js";
import { LocalRuntimeOwnerBindings, RuntimeWorker } from "../src/index.js";
import { TrustedRuntimeRequestAuthenticator } from "../src/trusted-composition.js";
import { authenticationRequest } from "./auth-fixture.js";
import { connectionString } from "./world-fixture.js";

interface DatabaseFixture {
  readonly tools: { readonly psql: string };
  readonly environment: Readonly<Record<string, string>>;
}

const TICKET_SIGNING_KEY = "a-test-connection-ticket-key";

const SCOPE = {
  tenantId: "tenant-runtime",
  worldId: "world-runtime",
  timelineId: "timeline-runtime",
  spaceId: "space-runtime",
};

// Every row of every base table, as JSON text, read by the superuser so row security hides nothing.
const DUMP_SQL = `SELECT coalesce(string_agg(query_to_xml(format('SELECT row_to_json(t)::text AS r FROM %I.%I t', table_schema, table_name), false, false, '')::text, E'\\n'), '')
FROM information_schema.tables
WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`;

afterEach(() => vi.restoreAllMocks());

describe("token secrecy", () => {
  it("stores, journals and logs no token or ticket", async () => {
    const logged: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, method).mockImplementation((...values: unknown[]) => {
        logged.push(values.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" "));
      });
    await withDisposableDatabase(async ({ tools, environment }: DatabaseFixture) => {
      await applyMigrations(tools, environment);
      const connection = (role: string) => connectionString(environment, "clockgrove", role);
      await psql(tools, environment, seedSql);
      await psql(
        tools,
        environment,
        await readFile(
          new URL("../../../db/fixtures/authentication-readers.sql", import.meta.url),
          "utf8",
        ),
      );
      const issuer = await createTestIssuer();
      await psql(
        tools,
        environment,
        `UPDATE clockgrove_management.identity_links SET issuer = '${issuer.issuer}' WHERE subject = 'local-subject';
         UPDATE clockgrove.world_memberships SET grants = ARRAY['runtime:no-op', 'runtime:world-observe', 'runtime:identity-link']`,
      );
      injectRuntimeComposition(undefined);
      const dependencies = composeRuntime({
        HYPERDRIVE: { connectionString: connection("clockgrove_runtime") },
        MANAGEMENT_DATABASE_URL: connection("clockgrove_management_reader"),
        WORLD_AUTHORIZATION_DATABASE_URL: connection("clockgrove_world_reader"),
        TRUSTED_ISSUERS: JSON.stringify([issuer.setting]),
        PROVIDER_ENVIRONMENT: "local",
      } as RuntimeEnvironment);
      const owners = new LocalRuntimeOwnerBindings(dependencies.canonical, dependencies.journal);
      const worker = new RuntimeWorker(
        new TrustedRuntimeRequestAuthenticator(dependencies.authentication),
        {
          getSpace: (routeName, scope) => owners.getSpace(routeName, scope),
          connectionTickets: { secret: TICKET_SIGNING_KEY },
          identityLinking: dependencies.identityLinking,
        },
      );
      const valid = await issuer.mint("local-subject", { expiresIn: 3600 });
      const expired = await issuer.mint("local-subject", {
        issuedAt: Math.floor(Date.now() / 1000) - 600,
        expiresIn: 300,
      });
      const forged = await (await createTestIssuer()).mint("local-subject");
      const untrusted = await (await createTestIssuer("https://untrusted.clockgrove.test")).mint(
        "local-subject",
      );
      const second = await issuer.mint("linked-subject", { expiresIn: 3600 });
      const command = (credential: string, overrides = {}) => {
        const input = authenticationRequest(overrides);
        input.headers.set("authorization", `Bearer ${credential}`);
        input.headers.set("x-correlation-id", "correlation-secrecy");
        return worker.fetch(input);
      };
      const post = (route: string, body: unknown) =>
        worker.fetch(
          new Request(`http://runtime.test${route}`, {
            method: "POST",
            headers: { authorization: `Bearer ${valid}`, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        );

      expect((await command(valid)).status).toBe(200);
      expect((await command(valid, { spaceId: "different" })).status).toBe(403);
      for (const refused of [expired, forged, untrusted])
        expect((await command(refused)).status).toBe(401);
      const exchanged = await post(CONNECTION_TICKET_ROUTE, SCOPE);
      expect(exchanged.status).toBe(200);
      const { ticket } = decodeConnectionTicket(await exchanged.json());
      expect(await (await post(IDENTITY_LINK_ROUTE, { ...SCOPE, token: second })).json()).toEqual({
        linked: true,
      });

      const dump = (await psqlQuery(tools, environment, DUMP_SQL)) as string;
      // Not vacuous: the dump holds the journaled command, its decision and the new link.
      expect(
        await psqlQuery(
          tools,
          environment,
          `SELECT (SELECT string_agg(correlation_id, ',') FROM clockgrove.events) || '|' ||
             (SELECT string_agg(outcome, ',') FROM clockgrove.authority_decisions) || '|' ||
             (SELECT linked_by_subject FROM clockgrove_management.identity_links WHERE subject = 'linked-subject')`,
        ),
      ).toBe("correlation-secrecy|allow|local-subject\n");
      expect(logged.length).toBeGreaterThan(0);
      const output = logged.join("\n");
      for (const carried of [valid, expired, forged, untrusted, second, ticket])
        for (const fragment of [carried, carried.slice(carried.lastIndexOf(".") + 1)]) {
          expect(dump).not.toContain(fragment);
          // bytea columns (command bytes) are dumped as hex.
          expect(dump).not.toContain(Buffer.from(fragment).toString("hex"));
          expect(output).not.toContain(fragment);
        }
    });
  });
});

const seedSql = `
INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('tenant-runtime', 'Runtime Test');
INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
VALUES ('tenant-runtime', 'principal-runtime');
INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status)
VALUES ('tenant-runtime', 'world-runtime', 'ready');
INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id)
VALUES ('tenant-runtime', 'world-runtime', 'timeline-runtime');
INSERT INTO clockgrove.timeline_partitions (
  tenant_id, world_id, timeline_id, partition_id, space_id, routing_epoch
) VALUES ('tenant-runtime', 'world-runtime', 'timeline-runtime', 'partition-runtime', 'space-runtime', 7);
INSERT INTO clockgrove.streams (tenant_id, world_id, timeline_id, partition_id, space_id, stream_id)
VALUES ('tenant-runtime', 'world-runtime', 'timeline-runtime', 'partition-runtime', 'space-runtime', 'stream-runtime');`;
