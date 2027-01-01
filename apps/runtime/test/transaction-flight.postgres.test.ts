// test-tier: 1
// test-reason: Holds real PostgreSQL replies at a loopback proxy.
// test-seconds: 2
// test-claim: Transaction setup arrives with the first query, only writes wait for commit, and setup failures cannot commit.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local database helper has no declarations.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { HyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { measuredOwner } from "../src/play-metrics.js";
import { connectionString } from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

const authorization = {
  tenantId: decodeOpaqueId("tenant-wire", "TenantId"),
  principalId: decodeOpaqueId("principal-wire", "PrincipalId"),
  privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
};

async function observe(
  run: (
    client: HyperdrivePostgreSqlClient,
    flights: string[][],
    reconnect: () => HyperdrivePostgreSqlClient,
    hold: (gate: (send: () => void) => void) => void,
  ) => Promise<void>,
) {
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    await fixture.withLoopbackTransport(async (port) => {
      const statements: RoundTrip[] = [];
      const flights: string[][] = [];
      let gate: (send: () => void) => void = (send) => send();
      const proxy = await distantDatabase(port, {
        delayMs: 0,
        sent: wire(statements),
        beforeReply(send) {
          if (statements.length)
            flights.push(
              statements
                .splice(0)
                .map(({ statement }) =>
                  statement.startsWith("SELECT set_config") ? "settings" : statement,
                ),
            );
          gate(send);
        },
      });
      const reconnect = () =>
        new HyperdrivePostgreSqlClient(
          connectionString(
            {
              ...fixture.environment,
              PGPORT: String(proxy.port),
              PGPASSWORD: fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
            },
            undefined,
            "clockgrove_admin",
          ),
        );
      const client = reconnect();
      try {
        await client.query("CREATE TABLE flight (n integer)");
        flights.length = 0;
        await run(client, flights, reconnect, (g) => {
          gate = g;
        });
      } finally {
        await client.close().catch(() => undefined);
        await proxy.close();
      }
    });
  });
}

it("sends setup before the first reply and carries read commits forward", async () => {
  await observe(async (client, flights) => {
    const read = () =>
      withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, () =>
        client.query("SELECT $1::int AS n", [7]),
      );
    const write = "INSERT INTO flight VALUES ($1)";
    const samples: string[][][] = [];
    for (let i = 0; i < 3; i++) {
      expect((await read()).rows).toEqual([{ n: 7 }]);
      await withClientTransaction(client, { authorization }, () => client.query(write, [i]));
      await withClientTransaction(client, { authorization }, async () => {
        await client.query(write, [i]);
        await client.query("SELECT n FROM flight");
      });
      samples.push(flights.splice(0));
    }
    for (const sample of samples)
      expect(sample).toEqual([
        ["BEGIN READ ONLY", "settings", "SELECT $1::int AS n"],
        ["COMMIT", "BEGIN", "settings", write],
        ["COMMIT"],
        ["BEGIN", "settings", write],
        ["SELECT n FROM flight"],
        ["COMMIT"],
      ]);
    await read();
    const portal = "SELECT $1::int AS n";
    const result = await measuredOwner(true, () =>
      client.queryThen(portal, [8], (row) => {
        expect(row).toEqual({ n: 8 });
        return [9];
      }),
    );
    expect(result.playMetrics).toMatchObject({ statements: 3, roundTrips: 2 });
    expect(result.rows).toEqual([{ n: 9 }]);
    expect(flights.splice(0)).toEqual([
      ["BEGIN READ ONLY", "settings", portal],
      ["COMMIT", portal],
      [portal],
    ]);
    await Promise.all([
      client.query("SELECT 1"),
      client.query("SELECT 1"),
      client.query("SELECT 1"),
    ]);
    expect(flights.splice(0)).toEqual([["SELECT 1", "SELECT 1", "SELECT 1"]]);
    await read();
    await client.close();
    expect(flights).toEqual([["BEGIN READ ONLY", "settings", "SELECT $1::int AS n"], ["COMMIT"]]);
  });
});

it("waits for the write commit reply", async () => {
  await observe(async (client, flights, _reconnect, hold) => {
    const held = Promise.withResolvers<() => void>();
    hold((send) => {
      if (flights.at(-1)?.at(-1) === "COMMIT") held.resolve(send);
      else send();
    });
    const written = withClientTransaction(client, {}, () =>
      client.query("INSERT INTO flight VALUES (1)"),
    );
    const first = await Promise.race([held.promise, written]);
    expect(typeof first).toBe("function");
    if (typeof first === "function") first();
    await written;
  });
});

it("reports the first opening or setting error and a lost session", async () => {
  await observe(async (client, flights, reconnect) => {
    const write = "INSERT INTO flight VALUES (99)";
    for (const [options, code] of [
      [{ begin: "BEGIN INVALID", authorization }, "42601"],
      [{ settings: { statement_timeout: "refused" } }, "22023"],
    ] as const) {
      await expect(
        withClientTransaction(client, options, () => client.query(write)),
      ).rejects.toMatchObject({ code });
      expect(flights.shift()).toEqual([
        "begin" in options ? options.begin : "BEGIN",
        "settings",
        write,
      ]);
      expect((await client.query("SELECT * FROM flight")).rows).toEqual([]);
      flights.length = 0;
    }
    await expect(
      withClientTransaction(client, { authorization }, async () => {
        await client.query(`${write} RETURNING pg_terminate_backend(pg_backend_pid())`);
      }),
    ).rejects.toMatchObject({ code: "57P01" });
    const independent = reconnect();
    try {
      expect((await independent.query("SELECT * FROM flight")).rows).toEqual([]);
    } finally {
      await independent.close();
    }
  });
});
