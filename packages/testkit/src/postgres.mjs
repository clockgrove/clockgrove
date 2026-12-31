// The shared PostgreSQL server of a Vitest run (issue 586). The run's global setup starts one
// cluster and applies the schema baseline to it once as the template `clockgrove_baseline`. A
// borrower (`withDisposableDatabase` in scripts/database/lib.mjs) connects to the cluster itself,
// makes its own copy with `CREATE DATABASE … TEMPLATE`, and drops the copy and the databases it made
// beside it (`<copy>_…`) when it is done. Coordination is PostgreSQL's own: a template other than the
// baseline (the native harness's provisioned world) is built once, by the borrower whose
// `CREATE DATABASE <template>_build` succeeds, and published by renaming it; the others wait for it.
// The builder holds a session on `_build` while it builds; a waiter that sees none for a while drops
// the abandoned build and starts it again.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, constants, mkdtemp, rm, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  applyMigrations,
  clientEnvironment,
  currentDatabaseTestContext,
  databaseFixture,
  psql,
  psqlQuery,
  sharedServerVariable,
  startPostgresCluster,
  unclaimedBaseline,
  withDatabaseFailureLog,
} from "../../../scripts/database/lib.mjs";
import { withoutSubprocessCancellation } from "../../../scripts/lib/subprocess.mjs";

const baseline = "clockgrove_baseline";
// How long a `_build` database may go without its builder's session before a waiter drops it.
const abandonedAfterMs = 10_000;

/**
 * Where the run's cluster lives: in memory where there is room, since every test copies a 21 MB
 * database and drops it, and a disk makes a copy take three times as long. Decision: room is 2 GB,
 * for 256 MB of WAL and some 80 copies at once; a run holds under 20.
 */
async function clusterParent() {
  const memory = "/dev/shm";
  try {
    await access(memory, constants.W_OK);
    const { bavail, bsize } = await statfs(memory);
    if (bavail * bsize >= 2 * 1024 ** 3) return memory;
  } catch {
    // No such file system here (macOS), or not ours to write.
  }
  return os.tmpdir();
}

/** Vitest global setup: one shared server per run; a nested run uses the one it inherits. */
export default async function setup() {
  if (process.env[sharedServerVariable]) return;
  // Copies come and go by the hundred and none outlives the run, so nothing is flushed to disk.
  // A backend compiling a query ignores its termination until it is done. A world that ends then
  // waits for it, and `DROP DATABASE … WITH (FORCE)` gives up after 5 s: nothing is compiled.
  const cluster = await startPostgresCluster({
    maxConnections: 500,
    settings: [
      "fsync=off",
      "synchronous_commit=off",
      "full_page_writes=off",
      "max_wal_size=256MB",
      "jit=off",
    ],
    parent: await clusterParent(),
  });
  try {
    await psql(
      cluster.tools,
      cluster.environment,
      `ALTER DATABASE clockgrove RENAME TO ${baseline}`,
    );
    await applyMigrations(cluster.tools, { ...cluster.environment, PGDATABASE: baseline });
  } catch (error) {
    await cluster.stop();
    throw error;
  }
  const { tools, port, password, socketDirectory, logPath } = cluster;
  process.env[sharedServerVariable] = JSON.stringify({
    tools,
    logPath,
    host: socketDirectory ?? "127.0.0.1",
    port,
    password,
  });
  return async () => {
    delete process.env[sharedServerVariable];
    await cluster.stop();
  };
}

let copies = 0;

/**
 * Borrows a copy of `template` (the migrated baseline when none) from the run's shared server for
 * `operation`; `template.build` makes an unbuilt template from a fresh copy of the baseline.
 */
export async function borrowDatabase(
  server,
  operation,
  template,
  testContext = currentDatabaseTestContext(),
) {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "clockgrove-database-"));
  let active = true;
  const fixture = (database) =>
    databaseFixture({ ...server, database, temporaryRoot, active: () => active });
  // `clockgrove_admin` on the cluster's maintenance database.
  const admin = clientEnvironment(server.host, server.port, server.password);
  const sql = (text) => psql(server.tools, admin, text, ["--quiet"]);
  // Unique across the run's processes, nested runs included.
  const database = `clockgrove_${process.pid}_${++copies}`;
  let failed = true;
  try {
    const source = template === undefined ? baseline : await built(template);
    await create(database, source);
    const result = await withDatabaseFailureLog(
      server.logPath,
      database,
      () => operation(fixture(database)),
      testContext,
    );
    failed = false;
    return result;
  } finally {
    active = false;
    await rm(temporaryRoot, { recursive: true, force: true });
    // The operation's own error wins over a failed drop.
    // A literal prefix: in LIKE the copy name's own underscores would match other copies.
    await drop(`datname = '${database}' OR starts_with(datname, '${database}_')`).catch((error) => {
      if (!failed) throw error;
    });
  }

  async function create(name, source) {
    await sql(
      `CREATE DATABASE ${name} OWNER clockgrove_migrator TEMPLATE ${source};
       ${source === baseline ? `COMMENT ON DATABASE ${name} IS '${unclaimedBaseline}';` : ""}`,
    );
  }

  /** Runs even after the caller's deadline or an interrupt has cancelled its scope. */
  function drop(where) {
    return withoutSubprocessCancellation(() =>
      psql(
        server.tools,
        admin,
        `SELECT format('DROP DATABASE %I WITH (FORCE)', datname) FROM pg_database WHERE ${where} \\gexec`,
      ),
    );
  }

  /** A session on `name` that lasts until `release()` or until this process exits. */
  async function hold(name) {
    // psql connects, then waits on stdin; the pipe closes with this process, and so does the session.
    const child = spawn(server.tools.psql, ["--no-psqlrc", "--quiet"], {
      env: { ...admin, PGDATABASE: name },
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exited = once(child, "exit");
    exited.catch(() => {});
    child.stdin.on("error", () => {});
    return async () => {
      child.stdin.end();
      await exited;
    };
  }

  /** The template's database: built here if no borrower has begun it, else awaited. */
  async function built({ name, build }) {
    // Names can be paths; a digest keeps the database name within PostgreSQL's 63 bytes.
    const published = `clockgrove_template_${createHash("sha256").update(name).digest("hex").slice(0, 24)}`;
    const building = `${published}_build`;
    // Each name present, with whether a session is on it.
    const present = async () =>
      new Map(
        (
          await psqlQuery(
            server.tools,
            admin,
            `SELECT datname, EXISTS (SELECT FROM pg_stat_activity a WHERE a.datname = d.datname)
             FROM pg_database d WHERE datname IN ('${published}', '${building}')`,
          )
        )
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split("|"))
          .map(([datname, live]) => [datname, live === "t"]),
      );
    let unattendedSince;
    for (;;) {
      const names = await present().catch((error) => {
        throw new Error(`waiting for database template ${name}: ${error.message}`, {
          cause: error,
        });
      });
      if (names.has(published)) return published;
      if (names.size === 0) {
        unattendedSince = undefined;
        // A borrower that lost the race to create it finds the winner's database and waits.
        const began = await create(building, baseline).then(
          () => true,
          async (error) => {
            if ((await present()).size > 0) return false;
            throw error;
          },
        );
        if (began) {
          let release;
          try {
            release = await hold(building);
            await withDatabaseFailureLog(
              server.logPath,
              building,
              () => build(fixture(building)),
              testContext,
            );
            await release();
            await sql(
              `SELECT pg_terminate_backend(pid, 10000) FROM pg_stat_activity WHERE datname = '${building}';
               ALTER DATABASE ${building} RENAME TO ${published};`,
            );
            return published;
          } catch (error) {
            await release?.().catch(() => {});
            await drop(`datname = '${building}'`).catch(() => {});
            throw error;
          }
        }
      } else if (names.get(building)) {
        unattendedSince = undefined;
      } else if (unattendedSince === undefined) {
        unattendedSince = Date.now();
      } else if (Date.now() - unattendedSince > abandonedAfterMs) {
        // Its builder is gone (a dead worker, a cancelled build): start again.
        await drop(`datname = '${building}'`);
        unattendedSince = undefined;
        continue;
      }
      await delay(100);
    }
  }
}
