import { createHash, createHmac, pbkdf2Sync, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ownedSubprocess,
  withoutSubprocessCancellation,
  withSubprocessDeadline,
} from "../lib/subprocess.mjs";

import { withOwnedPostgresWireBridge } from "./native-transport.mjs";
import { currentDatabaseTestContext } from "./test-context.mjs";

import { worldDatabaseSettings, worldQuerySetting } from "./world-settings.mjs";

export { currentDatabaseTestContext } from "./test-context.mjs";
export { copyWorldDatabase, worldDatabaseSettings } from "./world-settings.mjs";

export const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const requiredTools = [
  "initdb",
  "pg_ctl",
  "postgres",
  "psql",
  "pg_config",
  "pg_dump",
  "pg_restore",
];
// Supported compatibility policy: issue #994. Exact build pins live in toolchain.sh.
// PGDG's Debian/Ubuntu packages install the server tools here, off PATH, behind /usr/bin wrappers.
const debianPostgresBindir = "/usr/lib/postgresql/18/bin";

export async function discoverPostgresTools() {
  const pathDirectories = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  let fallback;
  // A tool missing from PATH comes from `pg_config --bindir`, or from the Debian directory when
  // pg_config is not on PATH either. The version check below still holds every tool to PostgreSQL 18.
  const fallbackBindir = () =>
    (fallback ??= findExecutable("pg_config", pathDirectories).then(async (pgConfig) =>
      pgConfig
        ? {
            directory: (await capture(pgConfig, ["--bindir"])).trim(),
            source: `${pgConfig} --bindir`,
          }
        : { directory: debianPostgresBindir, source: "the Debian default; no pg_config on PATH" },
    ));
  const locate = async (tool) => {
    const onPath = await findExecutable(tool, pathDirectories);
    if (onPath) return onPath;
    const { directory, source } = await fallbackBindir();
    const found = path.isAbsolute(directory) && (await findExecutable(tool, [directory]));
    if (!found) throw new Error(`${tool} was not found on PATH or in ${directory} (${source})`);
    return found;
  };
  const tools = Object.fromEntries(
    await Promise.all(requiredTools.map(async (tool) => [tool, await locate(tool)])),
  );
  const versions = await Promise.all(
    requiredTools.map((tool) =>
      capture(tools[tool], ["--version"]).then(
        (version) => ({ version }),
        (error) => ({ error }),
      ),
    ),
  );
  for (const [index, tool] of requiredTools.entries()) {
    const result = versions[index];
    if ("error" in result) throw result.error;
    assertSupportedPostgresVersion(result.version.trim(), tool);
  }
  return tools;
}

let ownServerReason;

/**
 * Declares that the calling test file needs a PostgreSQL server of its own, and why: it stops or
 * restarts the server, or asserts on server-wide state such as roles, `pg_stat_activity` or
 * `pg_locks`, or creates databases by fixed names. A file calls it once at its top level; Vitest
 * loads this module afresh for each file, so the declaration covers that file's databases only.
 */
export function needsOwnDatabaseServer(reason) {
  if (typeof reason !== "string" || reason.length === 0)
    throw new Error("needsOwnDatabaseServer names why the file needs a server of its own");
  ownServerReason = reason;
}

/**
 * Runs `operation` on a database of its own (see `applyMigrations` for its schema). Inside a Vitest
 * run whose global setup serves the shared database server (`@clockgrove/testkit/postgres`), the
 * database is a fresh copy of that server's template, named by the fixture's `database` and
 * `environment.PGDATABASE`; everywhere else, and in a file that `needsOwnDatabaseServer` or for
 * server `settings`, it is the `clockgrove` database of a cluster started for this call and stopped
 * after.
 * `deadlineMs` bounds the operation's commands; long runs pass a wider bound than the default.
 * `maxConnections` replaces PostgreSQL's default of 100 on an own server (the shared one allows 500).
 * `settings` adds server settings as `name=value` strings, such as preloaded libraries.
 * `template` names a database state `build` makes from a fresh database; the shared server builds it
 * once per run and copies it after, an own server builds it for this call.
 * @param {(fixture: object) => unknown} operation
 * @param {{deadlineMs?: number, maxConnections?: number, settings?: string[], template?: {build: Function}}} options */
export async function withDisposableDatabase(
  operation,
  { deadlineMs = 5 * 60_000, maxConnections, settings = [], template } = {},
) {
  const testContext = currentDatabaseTestContext();
  const shared =
    ownServerReason === undefined && settings.length === 0 && process.env[sharedServerVariable];
  return await withSubprocessDeadline(async () => {
    if (shared) {
      const { borrowDatabase } = await import("../../packages/testkit/src/postgres.mjs");
      return await borrowDatabase(JSON.parse(shared), operation, template, testContext);
    }
    const cluster = await startPostgresCluster({ maxConnections, settings });
    try {
      const fixture = cluster.fixture("clockgrove");
      return await withDatabaseFailureLog(
        cluster.logPath,
        undefined,
        async () => {
          await template?.build(fixture);
          return await operation(fixture);
        },
        testContext,
      );
    } finally {
      await cluster.stop();
    }
  }, deadlineMs);
}

/** A saved local world always owns its server, even when launched by a database test.
 * @param {{directory:string, password:string, resume:boolean}} save
 */
export function withSavedDatabase(save) {
  return async (operation, { deadlineMs }) =>
    withSubprocessDeadline(async () => {
      const cluster = await startPostgresCluster({ save });
      try {
        return await operation(cluster.fixture("clockgrove"));
      } finally {
        await cluster.stop();
      }
    }, deadlineMs);
}

/** The environment variable through which a Vitest run's workers find its shared database server. */
export const sharedServerVariable = "CLOCKGROVE_TEST_DATABASE_SERVER";
/** The comment the shared server sets on a fresh copy of its migrated baseline; see `applyMigrations`. */
export const unclaimedBaseline = "clockgrove baseline applied, not yet claimed";

/**
 * How every engine database is created (docs/runbooks/database.md#text-search-locale). Text search
 * (`clockgrove.cognitive_search_vector`, `clockgrove.actor_memory_query`) classifies characters by
 * the database's locale, so every database gets the one a hosted Neon PostgreSQL 18 database has:
 * the builtin provider's C.UTF-8, with C.UTF-8 collate and ctype. `applyMigrations` refuses any other.
 */
export const databaseCreateOptions =
  "OWNER clockgrove_migrator TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin LOCALE 'C.UTF-8'";
/** `datlocprovider datcollate datctype datlocale` of a database made with `databaseCreateOptions`. */
const databaseLocale = "b C.UTF-8 C.UTF-8 C.UTF-8";

/**
 * How clients reach the disposable cluster. `socket`: a Linux abstract Unix socket with trust
 * authentication and no TCP listener. `loopback`: a `127.0.0.1` TCP listener with no Unix socket and
 * SCRAM authentication by a per-run password, for machines where this process cannot listen on an
 * abstract Unix socket: sandboxes and containers whose seccomp filter refuses every `AF_UNIX`
 * socket, and systems other than Linux. A non-empty `CLOCKGROVE_TEST_DB_TRANSPORT` wins; otherwise
 * `socket` when `canListenOnAbstractSocket` resolves true, else `loopback`.
 */
export async function databaseTransport(
  environment = process.env,
  canListenOnAbstractSocket = abstractUnixSocketAvailable,
) {
  const explicit = environment.CLOCKGROVE_TEST_DB_TRANSPORT;
  if (explicit === "socket" || explicit === "loopback") return explicit;
  if (explicit !== undefined && explicit !== "")
    throw new Error(
      `CLOCKGROVE_TEST_DB_TRANSPORT must be "socket" or "loopback"; found ${JSON.stringify(explicit)}`,
    );
  return (await canListenOnAbstractSocket()) ? "socket" : "loopback";
}

/**
 * Whether this process can listen on a Linux abstract Unix socket, as PostgreSQL in `socket` mode
 * must. Its child processes inherit the same seccomp filter, so a refusal here is PostgreSQL's too.
 */
export async function abstractUnixSocketAvailable() {
  if (process.platform !== "linux") return false;
  return await new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ path: `\0clockgrove-probe-${process.pid}-${randomUUID()}` }, () =>
      server.close(() => resolve(true)),
    );
  });
}

async function hasPostmasterPid(dataDirectory) {
  return access(path.join(dataDirectory, "postmaster.pid")).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}

async function stopPostmaster(pgCtl, dataDirectory, saved) {
  // A timed-out journey has closed the output pipe. Progress writes can kill pg_ctl mid-stop.
  await withoutSubprocessCancellation(() =>
    run(
      pgCtl,
      [
        "--pgdata",
        dataDirectory,
        saved ? "--mode=fast" : "--mode=immediate",
        "--silent",
        "--wait",
        "--timeout=10",
        "stop",
      ],
      { timeoutMs: 12_000 },
    ),
  );
}

// pg_ctl status only tests PID liveness. Check the live server independently of
// the stale file, including which cluster it serves and whether it is the parent.
async function isSavedPostmaster(pid, dataDirectory) {
  if (process.platform === "linux") {
    const proc = `/proc/${pid}`;
    try {
      const executable = await readlink(`${proc}/exe`);
      if (
        path.basename(executable) !== "postgres" &&
        path.basename(executable) !== "postgres (deleted)"
      )
        return false;
      const [cwd, data, command] = await Promise.all([
        stat(`${proc}/cwd`),
        stat(dataDirectory),
        readFile(`${proc}/cmdline`, "utf8"),
      ]);
      return cwd.dev === data.dev && cwd.ino === data.ino && command.split("\0")[1] === "-D";
    } catch (error) {
      // Another user's process can reuse the PID and deny procfs inspection.
      if (["EACCES", "EPERM"].includes(error.code) && error.path?.startsWith(`${proc}/`))
        return false;
      if (error.code === "ESRCH") return false;
      if (error.code === "ENOENT") {
        // A missing procfs gives no evidence that the server has exited.
        await access("/proc/self/exe");
        return false;
      }
      throw error;
    }
  }

  // BSD ps reports the executable and pg_ctl's full launch arguments, including
  // paths with spaces. Match the next option too so a directory prefix cannot win.
  const inspect = async (field) => {
    const result = await ownedSubprocess("ps", ["-ww", "-p", pid, "-o", field]);
    if (result.status === 1 && !result.stderr.trim()) return "";
    assertCommandResult("ps", result);
    return result.stdout.trim();
  };
  const executable = await inspect("comm=");
  if (path.basename(executable) !== "postgres") return false;
  const command = await inspect("command=");
  const launch = command.indexOf(" -D ");
  return (
    launch > 0 &&
    path.basename(command.slice(0, launch)) === "postgres" &&
    command.startsWith(` -D ${dataDirectory} -c `, launch)
  );
}

// Only the save lock holder may stop a previous launcher's detached server.
// PostgreSQL itself refuses to start while a stale PID names a live process.
async function stopOrphan(dataDirectory, pgCtl) {
  const file = path.join(dataDirectory, "postmaster.pid");
  const pid = await readFile(file, "utf8").then(
    (contents) => contents.split("\n")[0],
    (error) => {
      if (error.code !== "ENOENT") throw error;
    },
  );
  if (pid === undefined) return;
  if (/^[1-9]\d*$/u.test(pid) && (await isSavedPostmaster(pid, dataDirectory)))
    await stopPostmaster(pgCtl, dataDirectory, true);
  else await rm(file, { force: true });
}

/** @param {string} root Unpublished world directory, under the launcher's exclusive lock. */
export async function discardUnpublishedWorld(root) {
  const dataDirectory = path.join(root, "data");
  if (await hasPostmasterPid(dataDirectory))
    await stopOrphan(dataDirectory, (await discoverPostgresTools()).pg_ctl);
  await rm(root, { recursive: true, force: true });
}

/**
 * Starts a PostgreSQL cluster in a new owner-private temporary directory, with the Clockgrove roles
 * and an empty `clockgrove` database (the directory in `parent`). `environment` reaches its `postgres` database as
 * `clockgrove_admin`; `fixture(database)` is the fixture callers receive for one of its databases;
 * `stop()` stops the server and removes the directory. The shared test server and an own server both
 * start here. A local save supplies an exclusively held directory and password instead,
 * retaining the synced cluster on stop.
 */
/** @param {{maxConnections?: number | undefined, settings?: string[], parent?: string, save?: {directory:string, password:string, resume:boolean}}} options */
export async function startPostgresCluster({
  maxConnections,
  settings = [],
  parent = os.tmpdir(),
  save,
} = {}) {
  const transport = save ? "loopback" : await databaseTransport();
  const tools = await discoverPostgresTools();
  const temporaryRoot =
    save?.directory ?? (await mkdtemp(path.join(parent, "clockgrove-postgres-")));
  const dataDirectory = path.join(temporaryRoot, "data");
  const socketDirectory =
    transport === "socket" ? `@clockgrove-${process.pid}-${randomUUID()}` : undefined;
  // Loopback TCP is reachable by every local process on a shared host, so it is never trusted.
  const password =
    save?.password ?? (transport === "loopback" ? randomBytes(32).toString("hex") : undefined);
  const logPath = path.join(temporaryRoot, "postgres.log");
  let port;
  let startAttempted = false;
  let active = true;
  const stop = async () => {
    active = false;
    // A timed-out pg_ctl may have started a live server.
    if (startAttempted) {
      if (save) await withoutSubprocessCancellation(() => stopOrphan(dataDirectory, tools.pg_ctl));
      else if (await hasPostmasterPid(dataDirectory))
        await stopPostmaster(tools.pg_ctl, dataDirectory, false);
    }
    // A failed stop preserves the directory and its ownership evidence for diagnosis.
    if (!save) await rm(temporaryRoot, { recursive: true, force: true });
  };
  try {
    if (save?.resume) {
      await stopOrphan(dataDirectory, tools.pg_ctl);
      await rm(logPath, { force: true });
    } else if (password === undefined) {
      await run(tools.initdb, [
        "--no-sync",
        "--pgdata",
        dataDirectory,
        "--username=clockgrove_admin",
        "--auth-local=trust",
        "--auth-host=reject",
        "--encoding=UTF8",
        "--no-locale",
      ]);
    } else {
      // Only disposable clusters skip fsync. The private root holds the password file for initdb.
      const passwordFile = path.join(temporaryRoot, "admin-password");
      await writeFile(passwordFile, `${password}\n`, { mode: 0o600, flag: "wx" });
      try {
        await run(tools.initdb, [
          ...(save ? [] : ["--no-sync"]),
          "--pgdata",
          dataDirectory,
          "--username=clockgrove_admin",
          `--pwfile=${passwordFile}`,
          "--auth-local=reject",
          "--auth-host=scram-sha-256",
          "--encoding=UTF8",
          "--no-locale",
        ]);
      } finally {
        await rm(passwordFile, { force: true });
      }
    }
    const serverOptions = () =>
      [
        ...(save ? [] : ["-F"]),
        "-c",
        "log_line_prefix=%m [%p] %d [%a] ",
        "-c",
        socketDirectory === undefined ? "listen_addresses=127.0.0.1" : "listen_addresses=",
        "-c",
        // Empty in loopback mode: any socket directory makes PostgreSQL create an AF_UNIX socket.
        `unix_socket_directories=${socketDirectory ?? ""}`,
        "-p",
        String(port),
        ...(maxConnections === undefined ? [] : ["-c", `max_connections=${maxConnections}`]),
        ...settings.flatMap((setting) => ["-c", setting]),
      ]
        .map(shellWord)
        .join(" ");
    // Another process can take the port between the probe and the start: probe again, up to three
    // times (decision: each collision needs another cluster starting in the same instant).
    for (let attempt = 1; ; attempt++) {
      port = await availablePort();
      try {
        startAttempted = true;
        await run(tools.pg_ctl, [
          "--pgdata",
          dataDirectory,
          "--log",
          logPath,
          "--options",
          serverOptions(),
          "--wait",
          "start",
        ]);
        break;
      } catch (error) {
        const serverLog = await readFile(logPath, "utf8").catch(() => "PostgreSQL wrote no log");
        const taken = serverLog.split("could not bind IPv4 address").length - 1;
        if (attempt < 3 && taken === attempt) continue;
        throw new Error(`${error.message}\n${serverLog}`);
      }
    }
    const environment = clientEnvironment(socketDirectory ?? "127.0.0.1", port, password);
    if (!save?.resume) await bootstrapRolesAndDatabase(tools, environment, password);
    return {
      tools,
      environment,
      port,
      password,
      socketDirectory,
      transport,
      temporaryRoot,
      logPath,
      stop,
      fixture: (database) =>
        databaseFixture({
          tools,
          host: socketDirectory ?? "127.0.0.1",
          port,
          password,
          database,
          temporaryRoot,
          logPath,
          dedicated: true,
          active: () => active,
        }),
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** How `clockgrove_admin` reaches a server's `postgres` database at `host` and `port`. */
export function clientEnvironment(host, port, password) {
  // An inherited PGPASSWORD never reaches the fixture: its presence marks loopback mode.
  const { PGPASSWORD: _inherited, ...inheritedEnvironment } = process.env;
  return {
    ...inheritedEnvironment,
    PGDATABASE: "postgres",
    PGHOST: host,
    PGPORT: String(port),
    PGUSER: "clockgrove_admin",
    // Every login role shares the run's password, so role switches through PGUSER still connect.
    ...(password === undefined ? {} : { PGPASSWORD: password }),
  };
}

/**
 * The fixture a database caller receives: `host` is `127.0.0.1` (loopback transport, `password`
 * set) or an abstract socket name `@clockgrove-…`; `database` is the database's own name, which
 * `environment` connects to as `PGDATABASE`.
 */
export function databaseFixture({
  tools,
  host,
  port,
  password,
  database,
  temporaryRoot,
  active,
  logPath,
  dedicated = false,
}) {
  const socketDirectory = password === undefined ? host : undefined;
  return {
    tools,
    /** The database's own name on its server, as `current_database()` reports it. */
    database,
    environment: { ...clientEnvironment(host, port, password), PGDATABASE: database },
    temporaryRoot,
    captureFailureLog: () => captureDatabaseFailureLog(logPath, dedicated ? undefined : database),
    transport: socketDirectory === undefined ? "loopback" : "socket",
    socketDirectory,
    // `options`: the bridge's `connections` (16 by default) and whether it `reuseSessions`
    // (native-transport.mjs).
    withLoopbackTransport: (callback, options) => {
      if (!active()) throw new Error("disposable fixture is no longer active");
      // PostgreSQL already listens on loopback TCP itself; no bridge is needed, and every
      // connection is a new session.
      if (socketDirectory === undefined) return callback(port);
      return withOwnedPostgresWireBridge(
        `\0${socketDirectory.slice(1)}/.s.PGSQL.${port}`,
        callback,
        options,
      );
    },
  };
}

async function bootstrapRolesAndDatabase(tools, environment, password) {
  const loginRoles = [
    "clockgrove_runtime",
    "clockgrove_support",
    "clockgrove_backup",
    "clockgrove_management_reader",
  ];
  // Only a SCRAM verifier enters SQL, so no statement, error or log carries the password.
  const passwords = [];
  if (password !== undefined)
    for (const role of loginRoles)
      passwords.push(`ALTER ROLE ${role} PASSWORD ${literal(scramVerifier(password))};`);
  await psql(
    tools,
    environment,
    `CREATE ROLE clockgrove_migrator
       NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS;
     CREATE ROLE clockgrove_mcp_secrets
       NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
     CREATE ROLE clockgrove_runtime
       LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
     CREATE ROLE clockgrove_support LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
     CREATE ROLE clockgrove_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
     CREATE ROLE clockgrove_management_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
     GRANT clockgrove_migrator TO clockgrove_admin;
     ${passwords.join("\n")}`,
  );
  await psql(tools, environment, `CREATE DATABASE clockgrove ${databaseCreateOptions};`);
}

const migrationsDirectory = path.join(repositoryRoot, "db/migrations");
/** An upgrade's file name: the UTC minute it was written, then what it does. Names sort in the order they run. */
export const namedUpgrade = /^\d{12}(?:-[a-z0-9]+)+\.sql$/u;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * The comment that says what a database's schema is: a digest of the baseline's files, each
 * `[name, bytes]` in name order, as releases.json lists it for a numbered release. It leaves out the
 * upgrades: one that changes only data leaves a database's schema, and so its stamp, as it was.
 */
export function schemaStamp(schemaFiles) {
  const hash = createHash("sha256");
  for (const [name, bytes] of schemaFiles) hash.update(`${name}\0`).update(bytes);
  return stampOf(hash.digest("hex"));
}
const stampOf = (digest) => `clockgrove baseline sha256:${digest}`;

/** SQL that records `upgrades` (`[name, bytes]`) as held by a database stamped `stamp`. */
export const recordUpgrades = (upgrades, stamp) =>
  upgrades
    .map(
      ([name, bytes]) =>
        `INSERT INTO clockgrove_release.named_upgrades(name, digest, stamp) VALUES (${literal(name)}, '${sha256(bytes)}', ${literal(stamp)});\n`,
    )
    .join("");

/** The named upgrades a database records; `read` returns the JSON `value` of a one-row query. */
export async function recordedUpgrades(read) {
  const exists = "to_regclass('clockgrove_release.named_upgrades') IS NOT NULL";
  if (!(await read(`SELECT to_json(${exists}) AS value`))) return [];
  return read(
    "SELECT coalesce(json_agg(u ORDER BY name), '[]') AS value FROM clockgrove_release.named_upgrades u",
  );
}

/**
 * The upgrades a database lacks, in the order they run, from its stamp and its recorded named
 * upgrades; or the `refusal` of a database this checkout's `main` never deployed.
 */
export async function resolveSchemaRelease(found, recorded) {
  // Limit untrusted schema comments to the deploy diagnostic budget (roleCheckFailures).
  const version =
    found === null ? "<missing>" : found.slice(0, 200).replace(/[^A-Za-z0-9 .:_-]/gu, "?");
  const refused = { refusal: `the database already holds another clockgrove schema: ${version}` };
  const { upgrades } = await schemaBaseline();
  if (recorded.length > 0) {
    const files = new Map(upgrades);
    const known = recorded.every(
      ({ name, digest }) => files.has(name) && sha256(files.get(name)) === digest,
    );
    if (!known || !recorded.some(({ stamp }) => stamp === found)) return refused;
    const held = new Set(recorded.map(({ name }) => name));
    return { numbered: [], named: upgrades.filter(([name]) => !held.has(name)) };
  }
  // Last deployed before named upgrades: its stamp is a numbered release's.
  const releases = JSON.parse(
    await readFile(path.join(migrationsDirectory, "releases.json"), "utf8"),
  );
  const current = releases.findIndex(({ baseline }) => stampOf(baseline) === found);
  if (current < 0) return refused;
  const numbered = [];
  for (let version = current + 1; version < releases.length; version++) {
    const sql = await readFile(path.join(migrationsDirectory, `${version}.sql`));
    if (sha256(sql) !== releases[version].upgrade)
      throw new Error(`db/migrations/${version}.sql checksum changed`);
    numbered.push([version, sql]);
  }
  return { numbered, named: upgrades };
}

/**
 * `sql`, a file of statements, as one statement. psql waits for an answer after each statement, so
 * a file sent as it is costs a round trip for each: the baseline's 4,200 or so took a deploy past
 * its limit from a distant runner. An error shows the statement's place in the file.
 */
const asOneStatement = ([name, sql]) => {
  const digest = sha256(sql);
  const [outer, inner] = [`$do_${digest}$`, `$sql_${digest}$`];
  return `DO ${outer} BEGIN EXECUTE ${inner}-- ${name}\n${sql}${inner}; END ${outer};\n`;
};

/**
 * The SQL that runs `numbered` (`[version, bytes]`) then `named` upgrades (`[name, bytes]`) and
 * records them under `stamp`: the same bytes that were checked, so the history says what ran.
 */
export function upgradeSql({ numbered, named }, stamp) {
  // Records come last: upgrade 4 creates the numbered table and the first named upgrade the other.
  const records = numbered.map(
    ([version, sql]) =>
      `INSERT INTO clockgrove_release.schema_upgrades(version, digest) VALUES (${version}, '${sha256(sql)}');\n`,
  );
  return Buffer.concat([
    // Numbered upgrade 2 grants to the retired role, even on projects predating that login.
    ...(numbered.some(([version]) => version === 2)
      ? [
          Buffer.from(`DO $$ BEGIN
          IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clockgrove_guest_admission') THEN
            CREATE ROLE clockgrove_guest_admission NOLOGIN;
          END IF;
        END $$;\n`),
        ]
      : []),
    ...[...numbered, ...named].map((file) => Buffer.from(asOneStatement(file))),
    Buffer.from(records.join("") + recordUpgrades(named, stamp)),
  ]);
}

export async function schemaBaseline() {
  const schemaDirectory = path.join(repositoryRoot, "db/schema");
  const files = (await readdir(schemaDirectory)).filter((name) => name.endsWith(".sql")).sort();
  if (files.length === 0) throw new Error("no schema baseline was found in db/schema");
  const read = (directory, names) =>
    Promise.all(names.map(async (name) => [name, await readFile(path.join(directory, name))]));
  const names = (await readdir(migrationsDirectory)).filter((name) => namedUpgrade.test(name));
  const upgrades = await read(migrationsDirectory, names.sort());
  // Kept as the schema's comment, which tells a database holding this baseline from any other.
  const schema = await read(schemaDirectory, files);
  return { schema, upgrades, stamp: schemaStamp(schema) };
}

// Fresh installs (including local-world bundles) need only the baseline. A deploy applies the
// upgrades a database lacks, except that staging and disposable worlds recreate a different schema.
/** @param {{recreateOtherSchema?: boolean}} options */
export async function applyMigrations(tools, environment, options = {}) {
  const { schema: baseline, upgrades, stamp } = await schemaBaseline();
  const availableVersion = (
    await psqlQuery(
      tools,
      environment,
      "SELECT default_version FROM pg_available_extensions WHERE name = 'vector'",
    )
  ).trim();
  assertSupportedPgvectorVersion(availableVersion, "available pgvector extension");
  const [schema, unclaimed, found, locale, database, configured] = JSON.parse(
    await psqlQuery(
      tools,
      environment,
      `SELECT json_build_array(to_regnamespace('clockgrove') IS NOT NULL,
              shobj_description(oid, 'pg_database') IS NOT DISTINCT FROM ${literal(unclaimedBaseline)},
              obj_description(to_regnamespace('clockgrove'), 'pg_namespace'),
              format('%s %s %s %s', datlocprovider, datcollate, datctype, coalesce(datlocale, '-')), datname,
              EXISTS (SELECT FROM pg_db_role_setting
                       WHERE setdatabase = pg_database.oid AND setrole = 0
                         AND ${literal(worldQuerySetting)} = ANY(setconfig)))
         FROM pg_database WHERE datname = current_database()`,
    ),
  );
  // A deploy shows only the first 200 characters of this line (`roleCheckFailures`).
  if (locale !== databaseLocale)
    throw new Error(
      `database locale ${locale} is not ${databaseLocale}; recreate: CREATE DATABASE <name> ${databaseCreateOptions}`,
    );
  // A resumed save can already have the current schema but lack the database default.
  const settings = worldDatabaseSettings(database);
  const unchanged = async () => {
    if (!configured) await psql(tools, environment, settings);
    return "unchanged";
  };
  const matches = schema && found === stamp;
  if (matches && unclaimed) {
    await psql(
      tools,
      environment,
      `${configured ? "" : `${settings};`}
       DO $$ BEGIN EXECUTE format('COMMENT ON DATABASE %I IS NULL', current_database()); END $$;`,
    );
    return "claimed";
  }
  const recreate = schema && !matches && options.recreateOtherSchema === true;
  const upgrade = schema && !recreate;
  // A new installation's baseline already contains every upgrade, so it only records them.
  /** @type {string | Buffer} */
  let input = baseline.map(asOneStatement).join("") + recordUpgrades(upgrades, stamp);
  if (upgrade) {
    const recorded = await recordedUpgrades(async (sql) =>
      JSON.parse(await psqlQuery(tools, environment, sql)),
    );
    const { refusal, numbered, named } = await resolveSchemaRelease(found, recorded);
    if (refusal !== undefined) {
      // Recreatable data under the same db/schema stays, whichever upgrades its records name.
      if (matches && options.recreateOtherSchema === true) return unchanged();
      throw new Error(refusal);
    }
    if (numbered.length + named.length === 0) {
      if (matches) return unchanged();
      throw new Error("db/schema changed without an upgrade in db/migrations");
    }
    input = upgradeSql({ numbered, named }, stamp);
  }
  if (!upgrade) await psql(tools, environment, "CREATE EXTENSION IF NOT EXISTS vector;");
  await verifyPgvectorVersion(tools, environment);
  await run(
    tools.psql,
    [
      "--no-psqlrc",
      "--quiet",
      "--set=ON_ERROR_STOP=1",
      "--single-transaction",
      "--command=SET ROLE clockgrove_migrator",
      ...(recreate ? [`--command=${dropClockgroveSchemas}`] : []),
      ...(upgrade
        ? [
            "--command=SELECT pg_advisory_xact_lock(hashtext('clockgrove_release.schema_upgrades'))",
            `--command=DO $$
            DECLARE observed text := obj_description(to_regnamespace('clockgrove'), 'pg_namespace');
            BEGIN
              IF observed IS DISTINCT FROM ${literal(found)} THEN
                RAISE EXCEPTION 'clockgrove schema changed during deployment: %',
                  coalesce(regexp_replace(left(observed, 200), '[^A-Za-z0-9 .:_-]', '?', 'g'), '<missing>');
              END IF;
            END $$;`,
          ]
        : []),
      "--file=-",
      ...(configured ? [] : [`--command=${settings}`]),
      `--command=COMMENT ON SCHEMA clockgrove IS ${literal(stamp)}`,
    ],
    // The whole baseline in one transaction takes longer than the 30 s subprocess default
    // against a fresh hosted database (the staging deploy of 6fb189b stopped at ETIMEDOUT).
    { environment, input, timeoutMs: 300_000 },
  );
  if (upgrade) return "upgraded";
  return recreate ? "recreated" : "created";
}

// Drops every schema an earlier baseline created, named `clockgrove` or `clockgrove_…`, with all
// it holds: tables, functions, policies and the grants on them. Roles, the `vector` extension and
// the database itself stay. Run as `clockgrove_migrator`, which owns them; a schema it does not own
// stops the transaction.
export const dropClockgroveSchemas = `DO $$
DECLARE stale text;
BEGIN
  FOR stale IN SELECT nspname FROM pg_namespace WHERE nspname ~ '^clockgrove(_.*)?$' LOOP
    EXECUTE format('DROP SCHEMA %I CASCADE', stale);
  END LOOP;
END $$;`;

export async function verifyPgvectorVersion(tools, environment) {
  const installedVersion = (
    await psqlQuery(
      tools,
      environment,
      "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
    )
  ).trim();
  assertSupportedPgvectorVersion(installedVersion, "installed pgvector extension");
}

export async function applySqlFile(tools, environment, relativePath) {
  const sql = await readFile(path.join(repositoryRoot, relativePath), "utf8");
  await psql(tools, environment, sql, ["--single-transaction"]);
}

export async function psql(tools, environment, sql, extraArguments = []) {
  await run(tools.psql, ["--no-psqlrc", "--set=ON_ERROR_STOP=1", ...extraArguments, "--file=-"], {
    environment,
    input: sql,
  });
}

/** @param {{viaStdin?: boolean}} options */
export async function psqlQuery(tools, environment, sql, options = {}) {
  const { viaStdin = false, ...execution } = options;
  return capture(
    tools.psql,
    [
      "--no-psqlrc",
      "--set=ON_ERROR_STOP=1",
      "--tuples-only",
      "--no-align",
      ...(viaStdin ? ["--file", "-"] : ["--command", sql]),
    ],
    { ...execution, environment, ...(viaStdin ? { input: sql } : {}) },
  );
}

/** @param {{environment?: NodeJS.ProcessEnv, input?: string | Buffer, timeoutMs?: number}} options */
export async function run(executable, arguments_, options = {}) {
  const result = await ownedSubprocess(executable, arguments_, {
    ...options,
    env: options.environment ?? process.env,
    inherit: true,
  });
  assertCommandResult(executable, result);
}

/** @param {{environment?: NodeJS.ProcessEnv, input?: string, timeoutMs?: number}} options */
async function capture(executable, arguments_, options = {}) {
  const result = await ownedSubprocess(executable, arguments_, {
    ...options,
    env: options.environment ?? process.env,
  });
  assertCommandResult(executable, result);
  return result.stdout;
}

function assertCommandResult(executable, result) {
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${executable} exited with ${result.status ?? result.signal}: ${result.stderr.trim()}`,
    );
}

async function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("could not allocate a local PostgreSQL port"));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

// PostgreSQL's stored SCRAM-SHA-256 form (RFC 5802, RFC 7677); a hex password needs no SASLprep.
export function scramVerifier(password) {
  const iterations = 4096;
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest("base64");
  const serverKey = createHmac("sha256", salted).update("Server Key").digest("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey}:${serverKey}`;
}

function literal(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function shellWord(value) {
  if (/^[A-Za-z0-9_./=:-]+$/u.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function findExecutable(name, directories) {
  for (const directory of directories) {
    const candidate = path.join(directory, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue with the next directory.
    }
  }
  return undefined;
}

export function assertSupportedPostgresVersion(version, source) {
  if (!/(?:^PostgreSQL |\(PostgreSQL\) )18\.\d+(?:\s|$)/u.test(version)) {
    throw new Error(`PostgreSQL 18 is required; ${source} reported: ${version || "none"}`);
  }
}

/** How a developer installs pgvector for their PostgreSQL 18 (docs/runbooks/database.md). */
export const pgvectorInstall =
  "Install it for PostgreSQL 18: on Debian or Ubuntu with the PGDG repository, apt-get install postgresql-18-pgvector; elsewhere, build it as https://github.com/pgvector/pgvector#installation says, with PG_CONFIG set to this PostgreSQL's pg_config.";

// PGDG installs 1.0 and Neon hosts 0.8; the engine's vector, vector_norm and <=> behave alike on both.
export function assertSupportedPgvectorVersion(version, source) {
  const [, line, patch] = /^(0\.8|1\.0)\.(\d+)$/u.exec(version) ?? [];
  if (line === undefined || (line === "0.8" && Number(patch) < 6)) {
    // `prerequisite`: a missing tool, not a defect; `world dev` prints the message alone.
    throw Object.assign(
      new Error(
        `${source} must be pgvector 1.0.x, or 0.8.6 or later in 0.8; found ${version || "none"}. ${pgvectorInstall}`,
      ),
      { prerequisite: true },
    );
  }
}

/** Capture an interval while its server exists. Undefined database owns the dedicated cluster. */
export async function captureDatabaseFailureLog(logPath, database) {
  const start = (await stat(logPath)).size;
  const read = async () => {
    try {
      const end = (await stat(logPath)).size;
      if (end <= start) return "";
      const file = await open(logPath, "r");
      try {
        // Decision: 64 KiB bounds each read and record; oversized records are discarded safely.
        const bytes = Buffer.alloc(64 * 1024);
        let pending = Buffer.alloc(0);
        let dropping = false;
        let context;
        const lines = [];
        let retained = 0;
        const frame =
          /^PL\/pgSQL function [a-zA-Z_][a-zA-Z_0-9.]*\([a-zA-Z_0-9, .[\]]*\) line [0-9]+(?: at [a-zA-Z ]+| during statement block local variable initialization)?$/;
        const keep = (line) => {
          lines.push(line);
          retained += Buffer.byteLength(line) + 1;
          // Decision: retain at most 1 MiB per report to bound failure output and memory
          // while keeping recent owned diagnostics; unrelated traffic cannot evict them.
          while (retained > 1024 * 1024) retained -= Buffer.byteLength(lines.shift()) + 1;
        };
        const flushContext = () => {
          if (!context) return;
          // SQL context wraps unescaped, possibly multiline SQL in quotes. Only frames outside
          // the complete quoted span are server-generated; frame-shaped payload lines are not.
          const first = context.lines.findIndex((line) => line.includes('"'));
          const quoted = context.lines.findLastIndex((line) => line.includes('"'));
          const last =
            first === quoted && context.lines[first]?.split('"').length === 2
              ? context.lines.length
              : quoted;
          for (const [index, line] of context.lines.entries())
            if ((first < 0 || index < first || index > last) && frame.test(line))
              keep(index === 0 ? `${context.prefix}${line}` : `\t${line}`);
          context = undefined;
        };
        const recordLine = (line) => {
          const record =
            /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}) [A-Za-z0-9:+-]+ \[([0-9]+)\] ([a-zA-Z0-9_./-]+) \[[^\r\n]*\] ([A-Z]+): {2}(.*)$/.exec(
              line,
            );
          if (!record) {
            if (context && line.startsWith("\t")) {
              context.size += Buffer.byteLength(line) + 1;
              if (context.size <= bytes.length) context.lines.push(line.slice(1));
              else context = undefined;
            } else context = undefined;
            return;
          }
          flushContext();
          const [, timestamp, pid, name, severity, message] = record;
          const owned =
            database === undefined || name === database || name.startsWith(`${database}_`);
          if (owned && severity === "CONTEXT")
            context = {
              prefix: `${timestamp} [${pid}] ${name} CONTEXT:  `,
              lines: [message],
              size: Buffer.byteLength(line) + 1,
            };
          // Server messages may interpolate rows; retain only fixed messages and function frames.
          const safeError =
            /^(?:ERROR|FATAL|PANIC)$/.test(severity) &&
            /^(?:canceling statement due to (?:statement|lock) timeout|terminating connection due to idle-in-transaction timeout|deadlock detected|division by zero|current transaction is aborted, commands ignored until end of transaction block|canceling statement due to user request)$/.test(
              message,
            );
          if (owned && safeError) keep(`${timestamp} [${pid}] ${name} ${severity}:  ${message}`);
        };
        for (let offset = start; offset < end; ) {
          const { bytesRead } = await file.read(
            bytes,
            0,
            Math.min(bytes.length, end - offset),
            offset,
          );
          if (bytesRead === 0) break;
          offset += bytesRead;
          let from = 0;
          while (from < bytesRead) {
            const found = bytes.indexOf(10, from);
            const newline = found >= 0 && found < bytesRead ? found : -1;
            const to = newline < 0 ? bytesRead : newline;
            if (!dropping && pending.length + to - from <= bytes.length)
              pending = Buffer.concat([pending, bytes.subarray(from, to)]);
            else {
              dropping = true;
              pending = Buffer.alloc(0);
              context = undefined;
            }
            if (newline < 0) break;
            if (!dropping) recordLine(pending.toString("utf8"));
            pending = Buffer.alloc(0);
            dropping = false;
            from = newline + 1;
          }
        }
        if (!dropping && pending.length === 0) flushContext();
        return lines.join("\n");
      } finally {
        await file.close();
      }
    } catch {
      // Diagnostic I/O must not replace the original failure.
      return "";
    }
  };
  let snapshot;
  const report = async () => {
    const text = snapshot ?? (await read());
    if (text) console.error(text);
  };
  report.snapshot = async () => {
    snapshot ??= await read();
  };
  return report;
}

/** Read the failed borrower's server log interval before its cluster is removed. */
export async function withDatabaseFailureLog(
  logPath,
  database,
  operation,
  testContext = currentDatabaseTestContext(),
) {
  const report = await captureDatabaseFailureLog(logPath, database);
  let reported = false;
  const reportOnce = async () => {
    if (reported) return;
    reported = true;
    await report();
  };
  testContext?.onTestFailed(reportOnce);
  try {
    return await operation();
  } catch (error) {
    // A missing prerequisite is the whole story; the server's log adds nothing to it.
    if (error?.prerequisite !== true) await reportOnce();
    throw error;
  } finally {
    // Borrowers may close the cluster before their test asserts its accumulated results.
    if (testContext) await report.snapshot();
  }
}
