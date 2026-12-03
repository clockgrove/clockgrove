// The shared PostgreSQL server of a Vitest run (issue 586). The run's global setup starts one
// cluster, applies the schema baseline to it once as the template `clockgrove_baseline`, and serves
// copies of it. A borrower (`withDisposableDatabase` in scripts/database/lib.mjs) opens a control
// connection, asks for a copy of a named template and connects to the cluster by the copy's own name;
// when the control connection closes, the copy is dropped. A template other than the baseline (the native harness's provisioned world) is
// built once by its first borrower, then copied by every later one.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import {
  applyMigrations,
  databaseFixture,
  databaseTransport,
  psql,
  sharedServerVariable,
  startPostgresCluster,
  unclaimedBaseline,
} from "../../../scripts/database/lib.mjs";

const baseline = "clockgrove_baseline";

/** Vitest global setup: one shared server per run; a nested run uses the one it inherits. */
export default async function setup() {
  if (process.env[sharedServerVariable]) return;
  const server = await startSharedDatabaseServer();
  process.env[sharedServerVariable] = JSON.stringify(server.address);
  return async () => {
    delete process.env[sharedServerVariable];
    await server.close();
  };
}

async function startSharedDatabaseServer() {
  // Copies come and go by the hundred and none outlives the run, so nothing is flushed to disk.
  const cluster = await startPostgresCluster({
    maxConnections: 500,
    settings: ["fsync=off", "synchronous_commit=off", "full_page_writes=off"],
  });
  const admin = cluster.environment;
  const sql = (text) => psql(cluster.tools, admin, text, ["--quiet"]);
  /** Each template by name: the promise of its database name, or of undefined if its build failed. */
  const templates = new Map([["baseline", Promise.resolve(baseline)]]);
  const sessions = new Set();
  let copies = 0;
  let builds = 0;
  let control;
  try {
    await sql(`ALTER DATABASE clockgrove RENAME TO ${baseline}`);
    await applyMigrations(cluster.tools, { ...admin, PGDATABASE: baseline });
    control = await listen((socket) => {
      // A failed drop leaves its copy until the cluster stops; the run goes on.
      const session = serve(socket).catch((error) => console.error("shared database:", error));
      sessions.add(session);
      session.finally(() => sessions.delete(session));
    });
  } catch (error) {
    await cluster.stop();
    throw error;
  }

  /** One control connection: a copy and, for an unbuilt template, its build. */
  async function serve(socket) {
    socket.on("error", () => socket.destroy());
    const messages = createInterface({ input: socket })[Symbol.asyncIterator]();
    const next = async () => {
      const { value, done } = await messages.next();
      if (done) throw new Error("the borrower closed its control connection");
      return JSON.parse(value);
    };
    const send = (message) => socket.write(`${JSON.stringify(message)}\n`);
    const closed = new Promise((resolve) => socket.once("close", resolve));
    const { template: key } = await next();
    let database;
    let publish;
    try {
      let source = await templates.get(key);
      while (templates.has(key) && source === undefined) source = await templates.get(key);
      if (source === undefined) {
        // This borrower builds the template from a fresh copy of the baseline.
        let resolve;
        templates.set(key, new Promise((done) => (resolve = done)));
        publish = resolve;
      }
      database = `clockgrove_${++copies}`;
      await sql(
        `CREATE DATABASE ${database} OWNER clockgrove_migrator TEMPLATE ${source ?? baseline};
         ${source === undefined || source === baseline ? `COMMENT ON DATABASE ${database} IS '${unclaimedBaseline}';` : ""}`,
      );
      send({ database, build: publish !== undefined });
      if (publish !== undefined) {
        await next();
        const built = `clockgrove_template_${++builds}`;
        await sql(
          `SELECT pg_terminate_backend(pid, 10000) FROM pg_stat_activity WHERE datname = '${database}';
           CREATE DATABASE ${built} TEMPLATE ${database};`,
        );
        publish(built);
        publish = undefined;
        send({ published: built });
      }
      await closed;
    } catch (error) {
      send({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (publish !== undefined) {
        templates.delete(key);
        publish(undefined);
      }
      socket.destroy();
      // The copy and any database its borrower made beside it (`<copy>_…`, the harness's pristine).
      if (database !== undefined)
        await psql(
          cluster.tools,
          admin,
          `SELECT format('DROP DATABASE %I WITH (FORCE)', datname) FROM pg_database
            WHERE datname = '${database}' OR datname LIKE '${database}\\_%' \\gexec`,
        );
    }
  }

  return {
    address: {
      control: control.connect,
      tools: cluster.tools,
      host: cluster.socketDirectory ?? "127.0.0.1",
      port: cluster.port,
      password: cluster.password,
    },
    async close() {
      await control.close();
      await Promise.allSettled([...sessions]);
      await cluster.stop();
    },
  };
}

/**
 * The control listener, on the run's transport: an abstract Unix socket beside the cluster's own,
 * or a loopback TCP port in loopback mode. `connect` is its address for `net.createConnection`.
 */
async function listen(onConnection) {
  const server = net.createServer(onConnection);
  const connect =
    databaseTransport() === "socket"
      ? { path: `\0clockgrove-control-${process.pid}-${randomUUID()}` }
      : { host: "127.0.0.1", port: 0 };
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(connect, resolve);
  });
  if (connect.port === 0) connect.port = server.address().port;
  return { connect, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/**
 * Borrows a copy of `template` (the migrated baseline when none) from the run's shared server for
 * `operation`; `template.build` makes an unbuilt template from a fresh copy of the baseline.
 */
export async function borrowDatabase(server, operation, template) {
  const control = net.createConnection(server.control);
  await new Promise((resolve, reject) => {
    control.once("connect", resolve);
    control.once("error", reject);
  });
  control.on("error", () => control.destroy());
  const messages = createInterface({ input: control })[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await messages.next();
    if (done) throw new Error("the shared database server closed the connection");
    const message = JSON.parse(value);
    if (message.error !== undefined) throw new Error(`shared database server: ${message.error}`);
    return message;
  };
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "clockgrove-database-"));
  let active = true;
  try {
    control.write(`${JSON.stringify({ template: template?.name ?? "baseline" })}\n`);
    const copy = await next();
    const fixture = databaseFixture({
      tools: server.tools,
      host: server.host,
      port: server.port,
      password: server.password,
      database: copy.database,
      temporaryRoot,
      active: () => active,
    });
    if (copy.build) {
      await template.build(fixture);
      control.write("{}\n");
      await next();
    }
    return await operation(fixture);
  } finally {
    active = false;
    control.destroy();
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}
