// test-tier: 1
// test-reason: Holds real PostgreSQL replies at a loopback proxy.
// test-seconds: 2
// test-claim: Transaction setup arrives with the first query, only writes wait for commit, and setup failures cannot commit.
//  A shared call carries the read commit with a competing refusal save.
import { NO_METRICS } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  applySqlFile,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local database helper has no declarations.
} from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import {
  HyperdrivePostgreSqlClient,
  withHyperdrivePostgreSqlClient,
  withPlaceSession,
  withPlayConnection,
} from "../src/hyperdrive-postgres.js";
import { OwnerActivation } from "../src/owner-activation.js";
import { saveRefusal } from "../src/player-history.js";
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
    runtime: string,
  ) => Promise<void>,
  history = false,
) {
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    if (history) {
      await applyMigrations(fixture.tools, fixture.environment);
      await applySqlFile(fixture.tools, fixture.environment, "tests/database/journal-fixture.sql");
    }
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
      const environment = {
        ...fixture.environment,
        PGPORT: String(proxy.port),
        PGPASSWORD: fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
      };
      const reconnect = () =>
        new HyperdrivePostgreSqlClient(
          connectionString(environment, undefined, "clockgrove_admin"),
        );
      const client = reconnect();
      try {
        await client.query("CREATE TABLE flight (n integer)");
        flights.length = 0;
        await run(
          client,
          flights,
          reconnect,
          (g) => {
            gate = g;
          },
          connectionString(environment),
        );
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

it("isolates a refusal from an owner read awaiting its first reply", async () => {
  await observe(async (admin, flights, _reconnect, hold, url) => {
    await admin.query(`INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      VALUES ('tenant-j-a','world-j-a','timeline-j-a','space-j-a','principal-j-a','member','persona',
        ARRAY['visitor'],ARRAY['runtime:world-observe'],'{"version":1,"allowedCategories":["public_scene"]}',now())`);
    flights.length = 0;
    const caller = {
      ...authorization,
      tenantId: decodeOpaqueId("tenant-j-a", "TenantId"),
      principalId: decodeOpaqueId("principal-j-a", "PrincipalId"),
    };
    const scope = {
      tenantId: caller.tenantId,
      worldId: decodeOpaqueId("world-j-a", "WorldId"),
      timelineId: decodeOpaqueId("timeline-j-a", "TimelineId"),
      spaceId: decodeOpaqueId("space-j-a", "SpaceId"),
    };
    const mode = "SHOW transaction_read_only";
    await withPlayConnection(url, () =>
      withPlaceSession(url, async () => {
        const held = Promise.withResolvers<() => void>();
        hold((send) => {
          if (flights.at(-1)?.at(-1) === mode) held.resolve(send);
          else send();
        });
        const read = withHyperdrivePostgreSqlClient(url, (client) => {
          const counted = new OwnerActivation(NO_METRICS, scope).counted(client);
          return withClientTransaction(
            counted,
            { authorization: caller, begin: "BEGIN READ ONLY" },
            () => counted.query(mode),
          );
        });
        const release = await Promise.race([
          held.promise,
          read.then(() => {
            throw new Error("missed read reply");
          }),
        ]);
        hold((send) => send());
        const save = withHyperdrivePostgreSqlClient(url, (client) =>
          saveRefusal(
            client,
            caller,
            scope,
            {
              id: "bye",
              kind: "say",
              operands: { text: "Goodbye." },
              outcome: { code: "not-joined" },
            },
            "partition-j-a",
            "persona",
            "member",
          ),
        );
        const probe = withHyperdrivePostgreSqlClient(url, (client) => client.query(mode));
        release();
        const [reading, saved, independent] = await Promise.all([read, save, probe]);
        expect(reading.rows).toEqual([{ transaction_read_only: "on" }]);
        expect(saved).toEqual({ recorded: true });
        expect(independent.rows).toEqual([{ transaction_read_only: "off" }]);
      }),
    );
    expect(flights).toEqual([
      ["BEGIN READ ONLY", "settings", mode],
      ["COMMIT", expect.stringContaining("INSERT INTO clockgrove.player_history"), mode],
    ]);
    expect(
      (
        await admin.query(
          `SELECT principal_id,summary FROM clockgrove.player_history WHERE act_id='bye'`,
        )
      ).rows,
    ).toEqual([
      {
        principal_id: "principal-j-a",
        summary: { kind: "say", operands: { text: "Goodbye." }, outcome: { code: "not-joined" } },
      },
    ]);
  }, true);
});
