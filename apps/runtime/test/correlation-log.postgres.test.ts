// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 1
// test-claim: A timed-out PostgreSQL statement logs its request correlation ID in application_name.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { withAtomicWorldCommands, withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  needsOwnDatabaseServer,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local database lifecycle helper has no declarations.
} from "../../../scripts/database/lib.mjs";
import { withHyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { connectionString, type DatabaseFixture } from "./world-fixture.js";

needsOwnDatabaseServer("it reads the PostgreSQL server log");

it("names the request correlation ID in a timed-out statement's server log", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture & { temporaryRoot: string }) => {
    const authorization = {
      tenantId: decodeOpaqueId("log-tenant", "TenantId"),
      principalId: decodeOpaqueId("log-principal", "PrincipalId"),
      privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
      correlationId: decodeOpaqueId("correlation-statement-timeout", "CorrelationId"),
    };
    await withHyperdrivePostgreSqlClient(connectionString(fixture.environment), async (client) => {
      await withHyperdrivePostgreSqlClient(
        connectionString(fixture.environment),
        async (observer) => {
          const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0] as {
            pid: number;
          };
          const applicationName = async () =>
            (
              await observer.query("SELECT application_name FROM pg_stat_activity WHERE pid = $1", [
                pid.pid,
              ])
            ).rows[0];
          const outerAuthorization = {
            tenantId: authorization.tenantId,
            principalId: authorization.principalId,
            privacyCeiling: authorization.privacyCeiling,
          };
          for (const baseline of ["", "session-baseline"]) {
            await client.query("SELECT set_config('application_name', $1, false)", [baseline]);
            await withAtomicWorldCommands(client, outerAuthorization, async (scoped) => {
              await withClientTransaction(scoped, { authorization }, async () => {
                expect(await applicationName()).toEqual({
                  application_name: "correlation-statement-timeout",
                });
              });
              expect(await applicationName()).toEqual({ application_name: baseline });
            });
            expect(await applicationName()).toEqual({ application_name: baseline });
          }
        },
      );
      await expect(
        withClientTransaction(client, { authorization }, async () => {
          // A short fixture deadline proves server logging without waiting for the product deadline.
          await client.query("SELECT set_config('statement_timeout', '10ms', true)");
          await client.query("SELECT pg_sleep(1)");
        }),
      ).rejects.toMatchObject({ code: "57014" });
    });
    const log = await readFile(join(fixture.temporaryRoot, "postgres.log"), "utf8");
    expect(
      log
        .split("\n")
        .filter((line) => line.includes("ERROR:  canceling statement due to statement timeout")),
    ).toEqual([
      expect.stringMatching(
        /\[correlation-statement-timeout\] ERROR: {2}canceling statement due to statement timeout$/u,
      ),
    ]);
    expect(log).toContain("[correlation-statement-timeout] STATEMENT:  SELECT pg_sleep(1)");
  });
});
