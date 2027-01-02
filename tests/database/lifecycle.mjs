import assertStrict from "node:assert/strict";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import startSharedDatabaseServer from "../../packages/testkit/src/postgres.mjs";
import {
  applyMigrations,
  assertSupportedPgvectorVersion,
  databaseCreateOptions,
  databaseTransport,
  psql,
  psqlQuery,
  sharedServerVariable,
  withDisposableDatabase,
} from "../../scripts/database/lib.mjs";
import { withSubprocessDeadline } from "../../scripts/lib/subprocess.mjs";

export async function testDisposableDatabaseLifecycle() {
  for (const source of ["available pgvector extension", "installed pgvector extension"]) {
    for (const version of ["0.8.6", "0.8.7", "0.8.9", "1.0.0", "1.0.3"])
      assertSupportedPgvectorVersion(version, source);
    for (const version of ["0.7.4", "0.8.5", "0.9.0", "1.1.0", ""]) {
      assertStrict.throws(
        () => assertSupportedPgvectorVersion(version, source),
        /1\.0\.x, or 0\.8\.6/u,
      );
    }
  }
  // No pgvector: `world dev` prints this one line, which says how to install it.
  assertStrict.throws(() => assertSupportedPgvectorVersion("", "available pgvector extension"), {
    prerequisite: true,
    message: /found none\. Install it .*apt-get install postgresql-18-pgvector/u,
  });
  // A machine that cannot listen on an abstract Unix socket (a sandbox refusing AF_UNIX) gets loopback.
  const yes = async () => true;
  const no = async () => false;
  assert((await databaseTransport({}, yes)) === "socket", "socket is not the default transport");
  assert((await databaseTransport({}, no)) === "loopback", "no Unix socket did not pick loopback");
  assert(
    (await databaseTransport({ CLOCKGROVE_TEST_DB_TRANSPORT: "socket" }, no)) === "socket",
    "the explicit transport did not win",
  );
  await assertStrict.rejects(
    databaseTransport({ CLOCKGROVE_TEST_DB_TRANSPORT: "tcp" }, yes),
    /CLOCKGROVE_TEST_DB_TRANSPORT/u,
  );
  const transport = await databaseTransport();
  const originalTmpdir = process.env.TMPDIR;
  // The supplied temporary root, not a fixed /tmp: sandboxes may provide only TMPDIR.
  const temporaryBase = tmpdir();
  const longTmpdirOwner = await mkdtemp(path.join(temporaryBase, "clockgrove-long-tmpdir-"));
  const longTmpdir = path.join(longTmpdirOwner, "x".repeat(140));
  await mkdir(longTmpdir);

  const resources = [];
  try {
    process.env.TMPDIR = temporaryBase;
    await probeLifecycle(resources);
    await assertRemoved(resources[0].temporaryRoot);

    process.env.TMPDIR = longTmpdir;
    const expectedFailure = new Error("deliberate lifecycle cleanup probe");
    let observedFailure;
    try {
      await probeLifecycle(resources, expectedFailure);
    } catch (error) {
      observedFailure = error;
    }
    assert(
      observedFailure === expectedFailure,
      "long-TMPDIR lifecycle did not preserve operation failure",
    );
    await assertRemoved(resources[1].temporaryRoot);

    assert(
      resources[0].temporaryRoot !== resources[1].temporaryRoot,
      "database clusters were reused",
    );
    assert(
      resources[1].temporaryRoot.startsWith(`${longTmpdir}${path.sep}`) &&
        Buffer.byteLength(resources[1].temporaryRoot) >= 108,
      "long-TMPDIR cluster did not exercise a path longer than the Unix-socket limit",
    );
    assert(
      resources[0].port !== resources[1].port ||
        resources[0].socketDirectory !== resources[1].socketDirectory,
      "database endpoints were reused",
    );
    for (const resource of resources) {
      assert(resource.transport === transport, "fixture used another transport");
      if (transport === "loopback") {
        assert(
          resource.socketDirectory === undefined && resource.host === "127.0.0.1",
          "loopback database exposed a Unix socket or a non-loopback host",
        );
        assert(resource.password, "loopback database had no per-run password");
        continue;
      }
      assert(
        resource.socketDirectory.startsWith("@clockgrove-"),
        "database socket was not abstract",
      );
      assert(
        Buffer.byteLength(`${resource.socketDirectory}/.s.PGSQL.${resource.port}`) < 108,
        "database socket exceeded the Linux Unix-socket limit",
      );
    }
  } finally {
    if (originalTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmpdir;
    await rm(longTmpdirOwner, { recursive: true, force: true });
  }
}

/**
 * The shared server of a test run (issue 586): each borrower gets its own copy, which its
 * environment names; the migrated baseline is claimed once; a template is built once and then
 * copied; a released copy is dropped.
 */
export async function testSharedDatabaseServer() {
  const stop = await startSharedDatabaseServer();
  try {
    let inserted;
    const bothInserted = new Promise((resolve) => (inserted = resolve));
    let pending = 2;
    const copies = await Promise.all(
      ["tenant-left", "tenant-right"].map((tenant) =>
        withDisposableDatabase(async ({ tools, environment, database }) => {
          await applyMigrations(tools, environment);
          // A copy already holding this baseline is left as it is.
          await applyMigrations(tools, environment);
          await psql(
            tools,
            environment,
            `INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('${tenant}', 'x')`,
          );
          if (--pending === 0) inserted();
          await bothInserted;
          const seen = await psqlQuery(
            tools,
            environment,
            "SELECT current_database() || '|' || string_agg(tenant_id, ',') FROM clockgrove.tenants",
          );
          assertStrict.equal(environment.PGDATABASE, database);
          assertStrict.equal(seen.trim(), `${database}|${tenant}`);
          return database;
        }),
      ),
    );
    assertStrict.notEqual(copies[0], copies[1]);
    let builds = 0;
    const template = {
      name: "lifecycle",
      build: async ({ tools, environment }) => {
        builds += 1;
        await applyMigrations(tools, environment);
        await psql(
          tools,
          environment,
          "INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('tenant-template', 'x')",
        );
      },
    };
    for (let round = 0; round < 2; round += 1)
      await withDisposableDatabase(
        async ({ tools, environment }) => {
          const tenants = "SELECT string_agg(tenant_id, ',') FROM clockgrove.tenants";
          assertStrict.equal(
            (await psqlQuery(tools, environment, tenants)).trim(),
            "tenant-template",
          );
          if (round === 1) {
            const admin = { ...environment, PGDATABASE: "postgres" };
            const left = `SELECT count(*) FROM pg_database WHERE datname IN ('${copies.join("', '")}')`;
            for (let tries = 0; (await psqlQuery(tools, admin, left)).trim() !== "0"; tries += 1) {
              assert(tries < 50, "a released copy was not dropped");
              await delay(100);
            }
          }
        },
        { template },
      );
    assertStrict.equal(builds, 1);
    await testSharedServerRecovery();
    await testSessionReuse();
  } finally {
    await stop();
  }
}

/**
 * The native bridge with `reuseSessions` (native-transport.mjs): a client that ends cleanly leaves
 * its session, reset, to the next client with the same startup packet; one inside a transaction
 * or another role's does not; a large message is joined once; clients past its limit wait their
 * turn; none outlives the bridge. In
 * loopback mode PostgreSQL itself listens and there is no bridge.
 */
async function testSessionReuse() {
  if ((await databaseTransport()) !== "socket") return;
  await withDisposableDatabase(async ({ tools, environment, withLoopbackTransport }) => {
    await withLoopbackTransport(
      async (port) => {
        const bridged = { ...environment, PGHOST: "127.0.0.1", PGPORT: String(port) };
        const sql = async (text, as = bridged) => (await psqlQuery(tools, as, text)).trim();
        const pid = "SELECT pg_backend_pid()";
        const left = await sql(
          `${pid}; SET statement_timeout = 1234; SELECT set_config('app.tenant_id', 'left', false);
           CREATE TEMP TABLE left_behind (); PREPARE left_behind AS SELECT 1;
           SELECT pg_advisory_lock(42); LISTEN left_behind`,
        );
        const [next, ...state] = (
          await sql(
            `SELECT pg_backend_pid() || '|' || current_setting('statement_timeout') || '|' ||
               coalesce(current_setting('app.tenant_id', true), '') || '|' ||
               (to_regclass('pg_temp.left_behind') IS NULL) || '|' ||
               (SELECT count(*) FROM pg_prepared_statements) || '|' ||
               (SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) || '|' ||
               (SELECT count(*) FROM pg_listening_channels())`,
          )
        ).split("|");
        assertStrict.equal(next, left.split("\n")[0], "a session its client ended was not reused");
        assertStrict.deepEqual(
          state,
          ["0", "", "true", "0", "0", "0"],
          "a reused session kept what its last client set",
        );
        const inTransaction = (await sql(`BEGIN; ${pid}`)).split("\n").at(-1);
        assert((await sql(pid)) !== inTransaction, "a session left in a transaction was reused");
        const reader = { ...bridged, PGUSER: "clockgrove_management_reader" };
        assert((await sql(pid, reader)) !== (await sql(pid)), "another role's session was reused");
        // A place's write is one message of tens of megabytes (issue 2291): joining what had arrived
        // again for each chunk outlasted its statement timeout.
        const size = 8 * 1024 * 1024;
        const { concat } = Buffer;
        let joined = 0;
        Buffer.concat = (list, length) => {
          const bytes = concat(list, length);
          joined += bytes.length;
          return bytes;
        };
        try {
          const text = `SELECT length('${"x".repeat(size)}')`;
          assertStrict.equal(
            (await psqlQuery(tools, bridged, text, { viaStdin: true })).trim(),
            String(size),
          );
        } finally {
          Buffer.concat = concat;
        }
        assert(joined < 3 * size, `the bridge copied ${joined} bytes to pass on ${size}`);
      },
      { reuseSessions: true },
    );
    // The runtime opens a connection per operation: a refused one fails that operation (issue 3117).
    await withLoopbackTransport(
      async (port) => {
        const bridged = { ...environment, PGHOST: "127.0.0.1", PGPORT: String(port) };
        const answers = await Promise.all(
          [1, 2, 3].map((n) => psqlQuery(tools, bridged, `SELECT ${n} FROM pg_sleep(0.2)`)),
        );
        assertStrict.deepEqual(
          answers.map((answer) => answer.trim()),
          ["1", "2", "3"],
          "a client past the bridge's limit did not wait its turn",
        );
      },
      { connections: 1, reuseSessions: true },
    );
    assertStrict.equal(
      (
        await psqlQuery(
          tools,
          environment,
          "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
        )
      ).trim(),
      "0",
      "a reused session outlived the bridge",
    );
  });
}

/** Cleanup runs past a cancelled scope; a failed or abandoned template build is built again. */
async function testSharedServerRecovery() {
  const { tools } = JSON.parse(process.env[sharedServerVariable]);
  const names = async (pattern) =>
    (
      await withDisposableDatabase(({ environment }) =>
        psqlQuery(
          tools,
          { ...environment, PGDATABASE: "postgres" },
          `SELECT string_agg(datname, ',' ORDER BY datname) FROM pg_database WHERE datname LIKE '${pattern}'`,
        ),
      )
    ).trim();
  // The deadline aborts the scope; the copy is still dropped and the operation's error kept.
  let cancelled;
  await assertStrict.rejects(
    withSubprocessDeadline(
      () =>
        withDisposableDatabase(async ({ database }) => {
          cancelled = database;
          await delay(1_500);
          throw new Error("the operation's own failure");
        }),
      1_000,
    ),
    /the operation's own failure/u,
  );
  assertStrict.equal(await names(cancelled), "");
  // Ending a copy drops its own `<copy>_…` siblings only, not a copy whose name differs where its
  // underscores are (another worker's `clockgrove_<pid>9<n>_…`).
  let bystander;
  await withDisposableDatabase(async ({ database, environment }) => {
    bystander = `${database.replace(/_(\d+)$/u, "9$1")}_bystander`;
    await psql(
      tools,
      { ...environment, PGDATABASE: "postgres" },
      `CREATE DATABASE ${bystander} ${databaseCreateOptions}`,
    );
  });
  assertStrict.equal(await names(bystander), bystander);
  await withDisposableDatabase(async ({ environment }) => {
    await psql(tools, { ...environment, PGDATABASE: "postgres" }, `DROP DATABASE ${bystander}`);
  });
  // A failed build leaves no `_build`; the next borrower builds it.
  const recovering = (fail) => ({
    name: `recovering-${fail}`,
    build: async ({ tools: buildTools, environment }) => {
      if (fail === "throws") throw new Error("build failed");
      await applyMigrations(buildTools, environment);
    },
  });
  await assertStrict.rejects(
    withDisposableDatabase(() => {}, { template: recovering("throws") }),
    /build failed/u,
  );
  assertStrict.equal(await names("clockgrove\\_template\\_%\\_build"), "");
  // A `_build` with no builder session (its worker died) is dropped by a waiter and rebuilt.
  let abandoned;
  await assertStrict.rejects(
    withDisposableDatabase(
      () => {
        throw new Error("unreachable");
      },
      {
        template: {
          name: "abandoned",
          build: async ({ database }) => {
            abandoned = database;
            throw new Error("abandon");
          },
        },
      },
    ),
    /abandon/u,
  );
  await withDisposableDatabase(async ({ environment }) => {
    await psql(
      tools,
      { ...environment, PGDATABASE: "postgres" },
      `CREATE DATABASE ${abandoned} ${databaseCreateOptions}`,
    );
  });
  let rebuilt = 0;
  await withDisposableDatabase(() => {}, {
    template: {
      name: "abandoned",
      build: async () => {
        rebuilt += 1;
      },
    },
  });
  assertStrict.equal(rebuilt, 1);
}

async function probeLifecycle(resources, failure) {
  await withDisposableDatabase(async (fixture) => {
    const { environment, socketDirectory, temporaryRoot, tools, transport } = fixture;
    const result = await psqlQuery(
      tools,
      environment,
      "SELECT current_database(), current_setting('server_version')",
    );
    assert(
      /^clockgrove\|18\.\d+(?:\s|$)/u.test(result.trim()),
      `unexpected PostgreSQL probe: ${result.trim()}`,
    );
    resources.push({
      port: environment.PGPORT,
      host: environment.PGHOST,
      password: environment.PGPASSWORD !== undefined,
      transport,
      socketDirectory,
      temporaryRoot,
    });
    if (failure !== undefined) throw failure;
  });
}

async function assertRemoved(target) {
  try {
    await access(target, constants.F_OK);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  throw new Error(`disposable database resource was not removed: ${target}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
