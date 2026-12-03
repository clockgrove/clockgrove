// The shared PostgreSQL server of a Vitest run (issue 586). The run's global setup starts one
// cluster, applies the schema baseline to it once as the template `clockgrove_baseline`, and serves
// copies of it. A borrower (`withDisposableDatabase` in scripts/database/lib.mjs) opens a control
// connection, asks for a copy of a named template and gets an endpoint of its own where the database
// name `clockgrove` reaches its copy; when the control connection closes, the endpoint closes and the
// copy is dropped. A template other than the baseline (the native harness's provisioned world) is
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
// PostgreSQL startup-phase request codes (protocol documentation, "Message Formats").
const SSL_REQUEST = 80877103;
const GSS_ENCRYPTION_REQUEST = 80877104;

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
  const upstream =
    cluster.socketDirectory === undefined
      ? { host: "127.0.0.1", port: cluster.port }
      : { path: `\0${cluster.socketDirectory.slice(1)}/.s.PGSQL.${cluster.port}` };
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
    control?.server.close();
    await cluster.stop();
    throw error;
  }

  /** One control connection: a copy, its endpoint and, for an unbuilt template, its build. */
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
    let endpoint;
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
      endpoint = await listen((client) => forward(client, upstream, database));
      send({ database, ...endpoint.address, build: publish !== undefined });
      if (publish !== undefined) {
        await next();
        const built = `clockgrove_template_${++builds}`;
        endpoint.drop();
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
      await endpoint?.close();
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
    address: { control: control.connect, tools: cluster.tools, password: cluster.password },
    async close() {
      await control.close();
      await Promise.allSettled([...sessions]);
      await cluster.stop();
    },
  };
}

/**
 * A listener of the run's transport, as clients name it (`host`, `port`): an abstract Unix socket
 * `@clockgrove-…` beside the cluster's own, or a loopback TCP port in loopback mode; `connect` is
 * the same for `net.createConnection`. `drop()` cuts every open connection; `close()` also stops
 * listening.
 */
async function listen(onConnection) {
  const connections = new Set();
  // Nagle's algorithm would hold each small protocol message for the peer's delayed ACK.
  const server = net.createServer({ noDelay: true }, (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    onConnection(socket);
  });
  const name = `@clockgrove-${process.pid}-${randomUUID()}`;
  const abstract = databaseTransport() === "socket" && { path: `\0${name.slice(1)}/.s.PGSQL.5432` };
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(abstract || { host: "127.0.0.1", port: 0 }, resolve);
  });
  const drop = () => {
    for (const socket of connections) socket.destroy();
  };
  return {
    server,
    address: abstract
      ? { host: name, port: 5432 }
      : { host: "127.0.0.1", port: server.address().port },
    connect: abstract || { host: "127.0.0.1", port: server.address().port },
    drop,
    close: () => {
      drop();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Passes one client connection to the cluster. Only the startup packet is read: its `database`
 * parameter `clockgrove` becomes the copy's name, and an SSL or GSS encryption request is declined
 * so the client sends its startup packet in the clear, as it would to the cluster itself (which
 * has no TLS). Everything after it passes through unread.
 */
function forward(client, upstream, database) {
  let pending = Buffer.alloc(0);
  const onData = (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 8 && pending.length >= pending.readInt32BE(0)) {
      const length = pending.readInt32BE(0);
      const code = pending.readInt32BE(4);
      if (code === SSL_REQUEST || code === GSS_ENCRYPTION_REQUEST) {
        pending = pending.subarray(length);
        client.write("N");
        continue;
      }
      client.off("data", onData);
      const server = net.createConnection({ ...upstream, noDelay: true });
      for (const socket of [client, server]) {
        socket.on("error", () => (client.destroy(), server.destroy()));
        socket.on("close", () => (client.destroy(), server.destroy()));
      }
      // Protocol 3.x startup packets carry parameters; a cancel request passes as it is.
      server.write(code >> 16 === 3 ? renamed(pending.subarray(0, length), database) : pending);
      if (code >> 16 === 3) server.write(pending.subarray(length));
      client.pipe(server);
      server.pipe(client);
      return;
    }
  };
  client.on("data", onData);
  client.on("error", () => client.destroy());
}

function renamed(packet, database) {
  const fields = packet
    .subarray(8, packet.length - 1)
    .toString("utf8")
    .split("\0");
  for (let index = 0; index + 1 < fields.length; index += 2)
    if (fields[index] === "database" && fields[index + 1] === "clockgrove")
      fields[index + 1] = database;
  const body = Buffer.from(`${fields.join("\0")}\0`, "utf8");
  const header = Buffer.alloc(8);
  header.writeInt32BE(body.length + 8, 0);
  header.writeInt32BE(packet.readInt32BE(4), 4);
  return Buffer.concat([header, body]);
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
      host: copy.host,
      port: copy.port,
      password: server.password,
      database: "clockgrove",
      serverName: copy.database,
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
