// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 1.6
// test-claim: No token or ticket is stored, journaled or logged

// Issue 669: no token or connection ticket is stored, journaled or logged. Every kind of request
// that carries one runs through the composed runtime (commands, the ticket exchange, the scene
// stream upgrade a ticket opens, identity linking, the world MCP server, a service issuer's token),
// then every row of every table, every console line and what the scene join hands on is searched.
import { readFile } from "node:fs/promises";
import {
  CONNECTION_TICKET_ROUTE,
  decodeConnectionTicket,
  IDENTITY_LINK_ROUTE,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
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
import entry, {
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
      const connection = (role: string) =>
        connectionString(environment, environment.PGDATABASE, role);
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
      // A game backend's service issuer, its `backend` subject linked to the same principal.
      const service = await createTestIssuer("https://backend.clockgrove.test");
      await psql(
        tools,
        environment,
        `UPDATE clockgrove_management.identity_links SET issuer = '${issuer.issuer}' WHERE subject = 'local-subject';
         INSERT INTO clockgrove_management.identity_links (issuer, subject, external_identity_id, principal_id)
         VALUES ('${service.issuer}', 'backend', 'identity-backend', 'principal-runtime');
         UPDATE clockgrove.world_memberships SET grants = ARRAY['runtime:no-op', 'runtime:world-observe', 'runtime:identity-link'],
           privacy_ceiling = '{"version":1,"allowedCategories":["operator_evidence","public_scene"]}'`,
      );
      // What the composed scene join hands the scene's owner: its URL and every header.
      const handedOn: string[] = [];
      const env = {
        HYPERDRIVE: { connectionString: connection("clockgrove_runtime") },
        MANAGEMENT_DATABASE_URL: connection("clockgrove_management_reader"),
        WORLD_AUTHORIZATION_DATABASE_URL: connection("clockgrove_world_reader"),
        TRUSTED_ISSUERS: JSON.stringify([
          issuer.setting,
          { ...service.setting, callerKind: "service" },
        ]),
        PROVIDER_ENVIRONMENT: "local",
        RUNTIME_ORIGIN: "http://runtime.test",
        RUNTIME_SIGNING_SECRET: TICKET_SIGNING_KEY,
        SPACE_DO: {
          idFromName: (name: string) => name,
          get: () => ({
            fetch: async (request: Request) => {
              handedOn.push(request.url, JSON.stringify([...request.headers]));
              return new Response(null, { status: 204 });
            },
          }),
        },
      } as unknown as RuntimeEnvironment;
      injectRuntimeComposition(undefined);
      const dependencies = composeRuntime(env);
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
      const backend = await service.mint("backend", { expiresIn: 3600 });
      const command = (credential: string, overrides = {}) => {
        const input = authenticationRequest(overrides);
        input.headers.set("authorization", `Bearer ${credential}`);
        input.headers.set("x-correlation-id", "correlation-secrecy");
        return worker.fetch(input);
      };
      const post = (route: string, body: unknown, credential = valid) =>
        worker.fetch(
          new Request(`http://runtime.test${route}`, {
            method: "POST",
            headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        );
      const ticketFor = async (credential: string) => {
        const exchanged = await post(CONNECTION_TICKET_ROUTE, SCOPE, credential);
        expect(exchanged.status).toBe(200);
        return decodeConnectionTicket(await exchanged.json()).ticket;
      };
      // The scene stream upgrade as a native client opens it: the ticket beside the scene protocol.
      const join = async (carried: string) => {
        const url = new URL("http://runtime.test/v1/projection");
        for (const [key, value] of Object.entries(SCOPE)) url.searchParams.set(key, value);
        const request = new Request(url, {
          headers: {
            upgrade: "websocket",
            "sec-websocket-protocol": `${SCENE_PROTOCOL}, ${SCENE_TICKET_PREFIX}${carried}`,
          },
        });
        return (await entry.fetch(request, env)).status;
      };
      // The world MCP server, which reads the token again for the client it names.
      const mcp = async (credential: string) =>
        (
          await entry.fetch(
            new Request("http://runtime.test/mcp", {
              method: "POST",
              headers: {
                authorization: `Bearer ${credential}`,
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                "mcp-protocol-version": "2025-11-25",
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
            }),
            env,
          )
        ).status;

      expect((await command(valid)).status).toBe(200);
      expect((await command(valid, { spaceId: "different" })).status).toBe(403);
      for (const refused of [expired, forged, untrusted])
        expect((await command(refused)).status).toBe(401);
      const ticket = await ticketFor(valid);
      expect(await join(ticket)).toBe(204);
      const serviceTicket = await ticketFor(backend);
      expect(await join(serviceTicket)).toBe(204);
      expect(handedOn.length).toBe(4);
      const mcpToken = await issuer.mint("local-subject", { claims: { azp: "agent" } });
      expect(await mcp(mcpToken)).toBe(200);
      expect(await mcp(expired)).toBe(401);
      // A game backend's command, journaled with the service as its caller.
      const serviceCommand = await command(backend, {
        commandId: "command-runtime-service",
        actionId: "action-runtime-service",
        eventId: "event-runtime-service",
        authorityDecisionId: "authority-runtime-service",
        expectedProjectionRevision: "1",
      });
      expect(serviceCommand.status).toBe(200);
      expect(await (await post(IDENTITY_LINK_ROUTE, { ...SCOPE, token: second })).json()).toEqual({
        linked: true,
      });

      const dump = (await psqlQuery(tools, environment, DUMP_SQL)) as string;
      // Not vacuous: the dump holds the person's and the service's journaled commands, their
      // decisions and the new link.
      expect(
        await psqlQuery(
          tools,
          environment,
          `SELECT (SELECT string_agg(correlation_id, ',') FROM clockgrove.events) || '|' ||
             (SELECT string_agg(outcome || ':' || coalesce(inputs->>'callerKind', '-'), ',' ORDER BY authority_decision_id)
                FROM clockgrove.authority_decisions) || '|' ||
             (SELECT linked_by_subject FROM clockgrove_management.identity_links WHERE subject = 'linked-subject')`,
        ),
      ).toBe("correlation-secrecy,correlation-secrecy|allow:person,allow:service|local-subject\n");
      expect(logged.length).toBeGreaterThan(0);
      const output = [...logged, ...handedOn].join("\n");
      for (const carried of [
        valid,
        expired,
        forged,
        untrusted,
        second,
        backend,
        mcpToken,
        ticket,
        serviceTicket,
      ])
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
