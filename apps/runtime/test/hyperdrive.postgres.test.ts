// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6.5
// test-claim: Trusted-issuer authentication and durable authority work together through the
//   Hyperdrive PostgreSQL adapter
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlManagementReaders,
  PostgreSqlWorldAuthorizationReader,
} from "@clockgrove/persistence";
import { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error -- shared repository-local catalog query has no declarations.
import { databaseIsolationQuery } from "../../../scripts/database/isolation.mjs";
import {
  applyMigrations,
  needsOwnDatabaseServer,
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
import {
  HyperdrivePostgreSqlClient,
  withHyperdrivePostgreSqlClient,
} from "../src/hyperdrive-postgres.js";
import { LocalRuntimeOwnerBindings, RuntimeWorker } from "../src/index.js";
import { TrustedRuntimeRequestAuthenticator } from "../src/trusted-composition.js";
import { authenticationRequest } from "./auth-fixture.js";
import { connectionString } from "./world-fixture.js";

needsOwnDatabaseServer("it terminates and counts the server's role sessions");

interface DatabaseFixture {
  readonly tools: { readonly psql: string };
  readonly environment: Readonly<Record<string, string>>;
}

describe("Hyperdrive PostgreSQL adapter", () => {
  it("composes trusted-issuer authentication and durable authority over isolated PostgreSQL", async () => {
    await withDisposableDatabase(async ({ tools, environment }: DatabaseFixture) => {
      await applyMigrations(tools, environment);
      const connection = (role: string) =>
        connectionString(environment, environment.PGDATABASE, role);
      const isolation = () =>
        withHyperdrivePostgreSqlClient(connection("clockgrove_admin"), async (client) => {
          await client.query("SET ROLE clockgrove_migrator");
          return (await client.query(databaseIsolationQuery)).rows[0] as Record<string, unknown>;
        });
      expect(Object.values(await isolation()).every((value) => value === true)).toBe(true);
      // Negative control: a reader that inherits the runtime role is reported.
      await psql(tools, environment, "GRANT clockgrove_runtime TO clockgrove_world_reader");
      expect(await isolation()).toMatchObject({
        readers_scoped_select: false,
        readers_cannot_write: false,
      });
      await psql(tools, environment, "REVOKE clockgrove_runtime FROM clockgrove_world_reader");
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
        `UPDATE clockgrove_management.identity_links SET issuer = '${issuer.issuer}' WHERE subject = 'local-subject'`,
      );
      injectRuntimeComposition(undefined);
      const fixtureCredential = await issuer.mint("local-subject", { expiresIn: 3600 });
      const env = {
        HYPERDRIVE: { connectionString: connection("clockgrove_runtime") },
        MANAGEMENT_DATABASE_URL: connection("clockgrove_management_reader"),
        WORLD_AUTHORIZATION_DATABASE_URL: connection("clockgrove_world_reader"),
        TRUSTED_ISSUERS: JSON.stringify([issuer.setting]),
        PROVIDER_ENVIRONMENT: "local",
      } as RuntimeEnvironment;
      const dependencies = composeRuntime(env);
      const authenticator = new TrustedRuntimeRequestAuthenticator(dependencies.authentication);
      const worker = new RuntimeWorker(
        authenticator,
        new LocalRuntimeOwnerBindings(dependencies.canonical, dependencies.journal),
      );
      for (const [consumer, channel] of [
        [dependencies.consumers.worldReactions, "world-reactions"],
        [dependencies.consumers.cognitiveIndexing, "cognitive-indexing"],
        [dependencies.consumers.externalEffects, "external-effects"],
      ] as const)
        await expect(
          consumer.consume(
            {
              schemaVersion: 2,
              messageId: "later-wave",
              channel,
              tenantId: "tenant-runtime",
              correlationId: "correlation-runtime",
              attemptHint: 1,
              payload: {},
            },
            (value) => value,
          ),
        ).rejects.toMatchObject(
          channel === "world-reactions"
            ? { name: "QueueMessageRefusedError", code: "inconsistent" }
            : channel === "cognitive-indexing"
              ? { name: "QueueMessageRefusedError", code: "malformed" }
              : { message: "runtime queue effect is unavailable in Wave 0" },
        );
      const request = (overrides = {}, credential = fixtureCredential) => {
        const input = authenticationRequest(overrides);
        input.headers.set("authorization", `Bearer ${credential}`);
        input.headers.set("x-correlation-id", "correlation-runtime");
        return input;
      };
      const authority = await authenticator.authenticate(request());
      expect(authority.principalId).toBe("principal-runtime");
      expect(authority.workspaceMembershipId).toBeUndefined();
      expect(authority.roles).toEqual(["world-member"]);
      expect(authority.privacyCeiling.allowedCategories).toEqual(["operator_evidence"]);
      // Identity linking through the composed Management port: a second subject links to the same
      // principal once, records who linked it, and then authenticates as that principal.
      const linking = dependencies.identityLinking;
      if (linking === undefined) throw new Error("composition has no identity linking");
      const linker = { issuer: issuer.issuer, subject: "local-subject" };
      const linkedCredential = await issuer.mint("linked-subject", { expiresIn: 3600 });
      await expect(authenticator.authenticate(request({}, linkedCredential))).rejects.toMatchObject(
        {
          reason: "unmapped-identity",
        },
      );
      expect(
        await linking.linkIdentity(issuer.issuer, "linked-subject", authority.principalId, linker),
      ).toBe("linked");
      expect(
        await linking.linkIdentity(issuer.issuer, "linked-subject", authority.principalId, linker),
      ).toBe("taken");
      expect((await authenticator.authenticate(request({}, linkedCredential))).principalId).toBe(
        "principal-runtime",
      );
      expect(
        (
          await psqlQuery(
            tools,
            environment,
            "SELECT principal_id || '|' || linked_by_issuer || '|' || linked_by_subject || '|' || (linked_at IS NOT NULL) FROM clockgrove_management.identity_links WHERE subject = 'linked-subject'",
          )
        ).trim(),
      ).toBe(`principal-runtime|${issuer.issuer}|local-subject|true`);
      const accepted = await worker.fetch(request());
      expect(accepted.status).toBe(200);
      const duplicate = await worker.fetch(request());
      expect(duplicate.status).toBe(200);
      expect(await duplicate.json()).toEqual(await accepted.json());
      // A principal revoked while the body arrives refuses even an exact retry, which is answered
      // from its stored outcome without authorization.
      const retry = request();
      const retryBody = new TextEncoder().encode(await retry.text());
      let sent = false;
      const trickled = new Request(retry.url, {
        method: "POST",
        headers: retry.headers,
        duplex: "half",
        // No high-water mark: nothing is pulled until the Worker reads the body, after the link read.
        body: new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              if (sent) return controller.close();
              sent = true;
              await psql(
                tools,
                environment,
                "UPDATE clockgrove_management.principals SET revoked_at = now()",
              );
              controller.enqueue(retryBody);
            },
          },
          { highWaterMark: 0 },
        ),
      } as RequestInit);
      expect((await worker.fetch(trickled)).status).toBe(401);
      await psql(
        tools,
        environment,
        "UPDATE clockgrove_management.principals SET revoked_at = NULL",
      );
      expect((await worker.fetch(request({ actionId: "conflict" }))).status).toBe(409);
      expect(
        (
          await psqlQuery(tools, environment, "SELECT correlation_id FROM clockgrove.events")
        ).trim(),
      ).toBe("correlation-runtime");
      for (const field of ["tenantId", "worldId", "timelineId", "spaceId"])
        expect((await worker.fetch(request({ [field]: "different" }))).status).toBe(403);
      await psql(
        tools,
        environment,
        `INSERT INTO clockgrove_management.workspace_memberships VALUES ('tenant-runtime', 'principal-runtime', 'admin-membership', ARRAY['workspace-admin'], ARRAY['runtime:no-op'], NULL)`,
      );
      expect((await authenticator.authenticate(request())).workspaceMembershipId).toBe(
        "admin-membership",
      );
      // Blocks the event loop until the matched idle backend has exited, so its termination is
      // still unread when cleanup ends the connection.
      const terminate = (backend: string) =>
        spawnSync(
          tools.psql,
          [
            "--no-psqlrc",
            "--tuples-only",
            "--no-align",
            "--command",
            `SELECT pg_terminate_backend(pid, 10000) FROM pg_stat_activity WHERE ${backend}`,
          ],
          { env: environment, encoding: "utf8", timeout: 30_000 },
        ).stdout;
      let terminated = "";
      const query = HyperdrivePostgreSqlClient.prototype.query;
      // The identity link read confirms: a termination after its COMMIT refuses the token.
      const afterLinkCommit = vi
        .spyOn(HyperdrivePostgreSqlClient.prototype, "query")
        .mockImplementation(async function (this: HyperdrivePostgreSqlClient, text, values) {
          const result = await query.call(this, text, values);
          if (text === "COMMIT") terminated = terminate("usename = 'clockgrove_management_reader'");
          return result;
        });
      await expect(
        dependencies.authentication.provider.authenticate(fixtureCredential),
      ).rejects.toMatchObject({ name: "TokenRefusedError", reason: "issuer-unavailable" });
      afterLinkCommit.mockRestore();
      expect(terminated).toBe("t\n");
      // An operation-owned client that confirms, as authentication reads do, refuses the same
      // ordering after its last query. Over loopback TCP Node reads the server's termination
      // (57P01) before the socket closes, so the refusal keeps that SQLSTATE.
      await expect(
        withHyperdrivePostgreSqlClient(
          connection("clockgrove_world_reader"),
          async (client) => {
            const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
            terminated = terminate(`pid = ${(rows[0] as { pid: number }).pid}`);
          },
          { confirm: true },
        ),
      ).rejects.toMatchObject({
        message: "PostgreSQL connection failed",
        code: environment.PGPASSWORD === undefined ? "08006" : "57P01",
      });
      expect(terminated).toBe("t\n");
      // A Workers socket can error as pg ends it (#1320): the close fails the pending read with an
      // error that has no Node code, which pg forwards. A clean session's work stands, confirmed or
      // not; a session left in a transaction, or one that failed before release, still fails.
      const end = Client.prototype.end;
      const failingEnd = vi.spyOn(Client.prototype, "end").mockImplementation(function (
        this: Client,
      ) {
        const { stream } = (this as unknown as { connection: { stream: NodeJS.EventEmitter } })
          .connection;
        const ended = (end as () => Promise<void>).call(this);
        stream.emit("error", new Error("Network connection lost."));
        return ended;
      });
      const read = (client: { query(text: string): Promise<{ rows: readonly unknown[] }> }) =>
        client.query("SELECT 1 AS one").then(({ rows }) => rows);
      for (const confirm of [false, true])
        expect(
          await withHyperdrivePostgreSqlClient(connection("clockgrove_world_reader"), read, {
            confirm,
          }),
        ).toEqual([{ one: 1 }]);
      // Every opening form counts: the authority reads open with BEGIN READ ONLY.
      for (const begin of ["BEGIN", "BEGIN READ ONLY"])
        await expect(
          withHyperdrivePostgreSqlClient(connection("clockgrove_world_reader"), async (client) => {
            await client.query(begin);
            return read(client);
          }),
        ).rejects.toThrow("PostgreSQL connection failed");
      failingEnd.mockRestore();
      await expect(
        withHyperdrivePostgreSqlClient(connection("clockgrove_world_reader"), async (client) => {
          const rows = await read(client);
          (client as unknown as { client: Client }).client.emit("error", new Error("lost"));
          return rows;
        }),
      ).rejects.toThrow("PostgreSQL connection failed");
      const principal = decodeOpaqueId("principal-runtime", "PrincipalId");
      const scope = {
        tenantId: authority.tenantId,
        worldId: authority.worldId!,
        timelineId: authority.timelineId!,
        spaceId: authority.spaceId!,
      };
      // Composed authority reads confirm: the same termination after a World read's COMMIT refuses.
      const afterCommit = vi
        .spyOn(HyperdrivePostgreSqlClient.prototype, "query")
        .mockImplementation(async function (this: HyperdrivePostgreSqlClient, text, values) {
          const result = await query.call(this, text, values);
          if (text === "COMMIT") terminated = terminate("usename = 'clockgrove_world_reader'");
          return result;
        });
      await expect(
        dependencies.authentication.world.resolveWorld(principal, scope),
      ).rejects.toThrow("authentication refused");
      afterCommit.mockRestore();
      expect(terminated).toBe("t\n");
      // An endpoint nothing listens on: a missing abstract socket, or loopback port 1.
      const outage = (role: string) => {
        const url = new URL(connection(role));
        if (url.searchParams.has("host"))
          url.searchParams.set("host", "\0clockgrove-nonexistent-owned-test-socket");
        else url.port = "1";
        return url.toString();
      };
      const unavailable = composeRuntime({
        ...env,
        MANAGEMENT_DATABASE_URL: outage("clockgrove_management_reader"),
        WORLD_AUTHORIZATION_DATABASE_URL: outage("clockgrove_world_reader"),
      });
      expect(
        (
          await new RuntimeWorker(
            new TrustedRuntimeRequestAuthenticator(unavailable.authentication),
            new LocalRuntimeOwnerBindings(unavailable.canonical, unavailable.journal),
          ).fetch(request())
        ).status,
      ).toBe(401);
      await psql(
        tools,
        environment,
        "UPDATE clockgrove_management.workspace_memberships SET revoked_at = now()",
      );
      expect((await authenticator.authenticate(request())).workspaceMembershipId).toBeUndefined();
      const expired = await issuer.mint("local-subject", {
        issuedAt: Math.floor(Date.now() / 1000) - 3600,
        expiresIn: 3599,
      });
      // The same issuer URL and subject, signed by a key the world does not trust.
      const forged = await (await createTestIssuer()).mint("local-subject", { expiresIn: 3600 });
      // Each revocation, expiry or malformed authority refuses: 401 for authentication, 403 (a new
      // command each, since an exact retry would return the stored outcome) for world authority.
      for (const [sql, status, commandId, credential] of [
        ["UPDATE clockgrove_management.principals SET revoked_at = now()", 401],
        ["UPDATE clockgrove_management.principals SET revoked_at = NULL", 401, undefined, expired],
        [
          "UPDATE clockgrove.world_memberships SET roles = ARRAY['duplicate', 'duplicate']",
          403,
          "command-duplicate-roles",
        ],
        [
          "UPDATE clockgrove.world_memberships SET roles = ARRAY['world-member'], grants = '{}'",
          403,
          "command-no-grant",
        ],
        [
          `UPDATE clockgrove.world_memberships SET grants = ARRAY['runtime:no-op'], privacy_ceiling = '{"version":1,"allowedCategories":["unknown"]}'`,
          403,
          "command-bad-ceiling",
        ],
        // A membership committed in the future is no authority yet, as for the database (#1204).
        [
          `UPDATE clockgrove.world_memberships SET privacy_ceiling = '{"version":1,"allowedCategories":["operator_evidence"]}', committed_at = now() + interval '1 hour'`,
          403,
          "command-future-commit",
        ],
        [
          `UPDATE clockgrove.world_memberships SET privacy_ceiling = '{"version":1,"allowedCategories":["operator_evidence"]}', revoked_at = now()`,
          403,
          "command-revoked",
        ],
        ["UPDATE clockgrove_management.identity_links SET revoked_at = now()", 401],
        [
          "UPDATE clockgrove_management.identity_links SET revoked_at = NULL, issuer = 'https://other.issuer.test'",
          401,
        ],
        [
          `UPDATE clockgrove_management.identity_links SET issuer = '${issuer.issuer}'`,
          401,
          undefined,
          forged,
        ],
      ] as const) {
        await psql(tools, environment, sql);
        expect(
          (await worker.fetch(request(commandId === undefined ? {} : { commandId }, credential)))
            .status,
        ).toBe(status);
      }
      for (const invalid of [
        { TRUSTED_ISSUERS: "" },
        { TRUSTED_ISSUERS: "not JSON" },
        { WORLD_AUTHORIZATION_DATABASE_URL: connection("clockgrove_runtime") },
        { MANAGEMENT_DATABASE_URL: "" },
        {
          MANAGEMENT_DATABASE_URL: connection("clockgrove_management_reader").replace(
            `/${environment.PGDATABASE}?`,
            "/other?",
          ),
        },
        { MANAGEMENT_DATABASE_URL: `${env.MANAGEMENT_DATABASE_URL}&user=clockgrove_migrator` },
      ]) {
        const config = composeRuntime({ ...env, ...invalid });
        const denied = new RuntimeWorker(
          new TrustedRuntimeRequestAuthenticator(config.authentication),
          new LocalRuntimeOwnerBindings(config.canonical, config.journal),
        );
        expect((await denied.fetch(request())).status).toBe(401);
      }
      await withHyperdrivePostgreSqlClient(
        connection("clockgrove_management_reader"),
        async (client) => {
          const reader = new PostgreSqlManagementReaders(client);
          expect(
            await reader.resolveIdentity("https://other.issuer.test", "local-subject"),
          ).toBeUndefined();
          expect(await reader.resolveIdentity(issuer.issuer, "unmapped-subject")).toBeUndefined();
          expect(
            await reader.resolvePrincipal({
              externalIdentityId: decodeOpaqueId("unknown", "ExternalIdentityId"),
              authentication: { issuer: issuer.issuer, authenticatedAt: 0, expiresAt: 0 },
              facts: {},
            }),
          ).toBeUndefined();
          const cleared = await client.query(
            "SELECT nullif(current_setting('lookup.issuer', true), '') AS issuer",
          );
          expect(cleared.rows).toEqual([{ issuer: null }]);
          await expect(
            client.query(
              "INSERT INTO clockgrove.tenant_principals VALUES ('tenant-runtime', 'unauthorized')",
            ),
          ).rejects.toThrow();
        },
      );
      await withHyperdrivePostgreSqlClient(
        connection("clockgrove_world_reader"),
        async (client) => {
          expect(
            await new PostgreSqlWorldAuthorizationReader(client).resolveWorld(principal, scope),
          ).toBeUndefined();
          expect(
            (await client.query("SELECT count(*)::int AS count FROM clockgrove.world_memberships"))
              .rows,
          ).toEqual([{ count: 0 }]);
          await expect(
            client.query("UPDATE clockgrove_management.identity_links SET revoked_at = NULL"),
          ).rejects.toThrow();
          await expect(
            client.query("UPDATE clockgrove.world_memberships SET revoked_at = NULL"),
          ).rejects.toThrow();
        },
      );
      // A failed operation still releases its connection.
      await expect(
        withHyperdrivePostgreSqlClient(connection("clockgrove_runtime"), async (client) => {
          await client.query("BEGIN");
          throw new Error("operation failure");
        }),
      ).rejects.toThrow("operation failure");
      expect(
        (
          await psqlQuery(
            tools,
            environment,
            "SELECT count(*) FROM pg_stat_activity WHERE usename IN ('clockgrove_runtime', 'clockgrove_management_reader', 'clockgrove_world_reader')",
          )
        ).trim(),
      ).toBe("0");
    });
  }, 60_000);
});

const seedSql = `
INSERT INTO clockgrove.tenants (tenant_id, display_name)
VALUES ('tenant-runtime', 'Runtime Test');
INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
VALUES ('tenant-runtime', 'principal-runtime');
INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status)
VALUES ('tenant-runtime', 'world-runtime', 'ready');
INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id)
VALUES ('tenant-runtime', 'world-runtime', 'timeline-runtime');
INSERT INTO clockgrove.timeline_partitions (
  tenant_id, world_id, timeline_id, partition_id, space_id, routing_epoch
) VALUES (
  'tenant-runtime', 'world-runtime', 'timeline-runtime', 'partition-runtime', 'space-runtime', 7
);
INSERT INTO clockgrove.streams (
  tenant_id, world_id, timeline_id, partition_id, space_id, stream_id
) VALUES (
  'tenant-runtime', 'world-runtime', 'timeline-runtime', 'partition-runtime',
  'space-runtime', 'stream-runtime'
);`;
