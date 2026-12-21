import { createHash, createHmac, pbkdf2Sync, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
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
import { baselineFiles, baselineText, listUpgrades, releasedSchema, sha256 } from "./upgrades.mjs";

export { currentDatabaseTestContext } from "./test-context.mjs";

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

/**
 * Starts a PostgreSQL cluster in a new owner-private temporary directory, with the Clockgrove roles
 * and an empty `clockgrove` database. `environment` reaches its `postgres` database as
 * `clockgrove_admin`; `fixture(database)` is the fixture callers receive for one of its databases;
 * `stop()` stops the server and removes the directory. The shared test server and an own server both
 * start here.
 */
/** @param {{maxConnections?: number | undefined, settings?: string[]}} options */
export async function startPostgresCluster({ maxConnections, settings = [] } = {}) {
  const transport = await databaseTransport();
  const tools = await discoverPostgresTools();
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "clockgrove-postgres-"));
  const dataDirectory = path.join(temporaryRoot, "data");
  const socketDirectory =
    transport === "socket" ? `@clockgrove-${process.pid}-${randomUUID()}` : undefined;
  // Loopback TCP is reachable by every local process on a shared host, so it is never trusted.
  const password = transport === "loopback" ? randomBytes(32).toString("hex") : undefined;
  const logPath = path.join(temporaryRoot, "postgres.log");
  const port = await availablePort();
  let startAttempted = false;
  let active = true;
  const stop = async () => {
    active = false;
    // pg_ctl can time out after creating a live postmaster. Inspect our owned directory
    // on every attempted start, including failure, before deciding it can be removed.
    if (
      startAttempted &&
      (await access(path.join(dataDirectory, "postmaster.pid")).then(
        () => true,
        (error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      ))
    ) {
      await withoutSubprocessCancellation(() =>
        run(
          tools.pg_ctl,
          ["--pgdata", dataDirectory, "--mode=immediate", "--wait", "--timeout=10", "stop"],
          { timeoutMs: 12_000 },
        ),
      );
    }
    // A failed stop preserves the directory and its ownership evidence for diagnosis.
    await rm(temporaryRoot, { recursive: true, force: true });
  };
  try {
    // These disposable clusters already run with -F and are removed on close; initdb needs no fsync.
    if (password === undefined) {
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
      // The owner-private (mkdtemp, 0700) root holds the password file only for initdb.
      const passwordFile = path.join(temporaryRoot, "admin-password");
      await writeFile(passwordFile, `${password}\n`, { mode: 0o600, flag: "wx" });
      try {
        await run(tools.initdb, [
          "--no-sync",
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
    const serverOptions = [
      "-F",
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
    try {
      startAttempted = true;
      await run(tools.pg_ctl, [
        "--pgdata",
        dataDirectory,
        "--log",
        logPath,
        "--options",
        serverOptions,
        "--wait",
        "start",
      ]);
    } catch (error) {
      const serverLog = await readFile(logPath, "utf8").catch(() => "PostgreSQL wrote no log");
      throw new Error(`${error.message}\n${serverLog}`);
    }
    const environment = clientEnvironment(socketDirectory ?? "127.0.0.1", port, password);
    await bootstrapRolesAndDatabase(tools, environment, password);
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
    "clockgrove_world_reader",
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
     CREATE ROLE clockgrove_world_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
     GRANT clockgrove_migrator TO clockgrove_admin;
     ${passwords.join("\n")}`,
  );
  await psql(tools, environment, `CREATE DATABASE clockgrove ${databaseCreateOptions};`);
}

/**
 * Brings the database's schema to this build's version (db/upgrades/README.md), as
 * `clockgrove_migrator`. A database without the `clockgrove` schema is created from the baseline in
 * `db/schema/` (every `*.sql` file, in file-name order, in one `psql` invocation and one transaction)
 * and records the version in the ledger `clockgrove_schema.upgrades`. One at an earlier released
 * version, whose recorded upgrades are this tree's, gets the missing `db/upgrades/` files applied in
 * place in one session, each in its own transaction; a failure keeps the ones before it. One already
 * at this version is left as it is. A fresh copy of the shared test server's migrated baseline, which
 * the server marks unclaimed, is claimed on the first call. Anything else (a newer version, a version
 * no release shipped, upgrades that differ, no ledger) is refused, except with `recreateOtherSchema`
 * (the staging deploy only, `scripts/database/migrate.mjs`): every `clockgrove`-prefixed schema is
 * dropped and the baseline applied in the same transaction, so a failure keeps the old one.
 * `dbDirectory` (tests only) reads the baseline and upgrades of another release's `db/` directory;
 * `onUpgrade(from, to)` is told the versions of an in-place upgrade.
 * Returns `"created"`, `"claimed"`, `"unchanged"`, `"upgraded"` or `"recreated"`.
 */
/** @param {{recreateOtherSchema?: boolean, dbDirectory?: string, onUpgrade?: (from: number, to: number) => void}} options */
export async function applyMigrations(tools, environment, options = {}) {
  const dbDirectory = options.dbDirectory ?? path.join(repositoryRoot, "db");
  const files = await baselineFiles(dbDirectory);
  if (files.length === 0) throw new Error("no schema baseline was found in db/schema");
  const upgrades = await listUpgrades(dbDirectory);
  const head = upgrades.length;
  const baselineDigest = sha256(await baselineText(dbDirectory));
  const availableVersion = (
    await psqlQuery(
      tools,
      environment,
      "SELECT default_version FROM pg_available_extensions WHERE name = 'vector'",
    )
  ).trim();
  assertSupportedPgvectorVersion(availableVersion, "available pgvector extension");
  const [schema, unclaimed, ledger, comment, locale] = (
    await psqlQuery(
      tools,
      environment,
      `SELECT to_regnamespace('clockgrove') IS NOT NULL OR to_regnamespace('clockgrove_schema') IS NOT NULL,
              shobj_description(oid, 'pg_database') IS NOT DISTINCT FROM ${literal(unclaimedBaseline)},
              to_regclass('clockgrove_schema.upgrades') IS NOT NULL,
              coalesce(replace(obj_description(to_regnamespace('clockgrove'), 'pg_namespace'), '|', ' '), ''),
              format('%s %s %s %s', datlocprovider, datcollate, datctype, coalesce(datlocale, '-'))
         FROM pg_database WHERE datname = current_database()`,
    )
  )
    .trim()
    .split("|");
  // A deploy shows only the first 200 characters of this line (`roleCheckFailures`).
  if (locale !== databaseLocale)
    throw new Error(
      `database locale ${locale} is not ${databaseLocale}; recreate: CREATE DATABASE <name> ${databaseCreateOptions}`,
    );
  if (schema === "t" && unclaimed === "t") {
    await psql(
      tools,
      environment,
      "DO $$ BEGIN EXECUTE format('COMMENT ON DATABASE %I IS NULL', current_database()); END $$;",
    );
    return "claimed";
  }
  const recordBaseline = `--command=INSERT INTO clockgrove_schema.upgrades (version, upgrade, sha256, target) VALUES (${head}, 'baseline', ${literal(baselineDigest)}, ${head})`;
  if (schema === "t") {
    // The ledger has no grants, so it is read as its owner.
    const rows =
      ledger === "t"
        ? (
            await psqlQuery(
              tools,
              environment,
              "SET ROLE clockgrove_migrator; SELECT version, upgrade, sha256, target, finished_at IS NOT NULL FROM clockgrove_schema.upgrades ORDER BY version",
            )
          )
            .split("\n")
            // psql prints the SET's command tag before the rows.
            .filter((line) => /^\d+\|/u.test(line))
            .map((line) => {
              const [version, upgrade, digest, target, finished] = line.split("|");
              return {
                version: Number(version),
                upgrade,
                sha256: digest,
                target: Number(target),
                finished: finished === "t",
              };
            })
        : [];
    const refusal = await schemaVersionRefusal(
      rows,
      comment,
      upgrades,
      baselineDigest,
      dbDirectory,
    );
    if (refusal === undefined) {
      const from = rows.at(-1).version;
      if (from === head) return "unchanged";
      await applyUpgrades(tools, environment, upgrades.slice(from), head);
      options.onUpgrade?.(from, head);
      return "upgraded";
    }
    if (options.recreateOtherSchema !== true) throw new Error(refusal);
  }
  const recreate = schema === "t";
  await psql(tools, environment, "CREATE EXTENSION IF NOT EXISTS vector;");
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
      ...files.map((file) => `--file=${file.path}`),
      recordBaseline,
    ],
    // The whole baseline in one transaction takes longer than the 30 s subprocess default
    // against a fresh hosted database (the staging deploy of 6fb189b stopped at ETIMEDOUT).
    { environment, timeoutMs: 300_000 },
  );
  return recreate ? "recreated" : "created";
}

// Why a database holding a clockgrove schema cannot be brought to this build's version in place, or
// undefined when it can. The whole ledger is checked: it starts from a baseline a release shipped
// (its digest that release's snapshot) or this build's, each upgrade after it is this tree's, every
// row was written by a released build or this one, and no upgrade is left unfinished. So a deploy
// of this build resumes its own interrupted upgrade, and refuses a database an unreleased build
// upgraded. The message names the version found first and stays under 200 characters: a deploy
// shows only the first 200 characters of the error line.
async function schemaVersionRefusal(rows, comment, upgrades, baselineDigest, dbDirectory) {
  const head = upgrades.length;
  if (rows.length === 0) {
    const stamp = comment.match(/^clockgrove baseline sha256:(\S{1,12})/u);
    const found = stamp ? `baseline sha256:${stamp[1]}` : "unversioned";
    return `the database holds an unknown clockgrove schema (${found}); it has no schema version to upgrade from`;
  }
  const found = rows.at(-1).version;
  const unfinished = rows.find((row) => !row.finished);
  if (unfinished)
    return `the database holds clockgrove schema version ${found}, with ${unfinished.upgrade} started and never finished; repair it by hand first`;
  if (found > head)
    return `the database holds clockgrove schema version ${found}, newer than this release's ${head}; deploy a release at version ${found} or later`;
  const [origin, ...applied] = rows;
  const released = await releasedSchema(dbDirectory);
  const releasedDigest = async (version) => {
    try {
      return sha256(await released.snapshot(version));
    } catch {
      return undefined;
    }
  };
  // A row written by a build at a version no release shipped, other than this build's, is a deploy
  // of an unreleased build, finished or not; so is a database created at such a version.
  const shipped = (version) => version === head || released.versions.includes(version);
  if (!shipped(origin.version) || rows.some((row) => !shipped(row.target)))
    return `the database holds clockgrove schema version ${found}, which no release shipped; it cannot be upgraded in place`;
  const agrees =
    origin.upgrade === "baseline" &&
    origin.sha256 ===
      (origin.version === head ? baselineDigest : await releasedDigest(origin.version)) &&
    applied.every(
      (row, index) =>
        row.version === origin.version + index + 1 &&
        upgrades[row.version - 1]?.name === row.upgrade &&
        upgrades[row.version - 1]?.sha256 === row.sha256,
    );
  if (!agrees)
    return `the database holds clockgrove schema version ${found}, whose recorded baseline or upgrades differ from every release's`;
  return undefined;
}

// One psql session, so the role and empty search_path hold for every upgrade. A session advisory
// lock serializes deploys, and each upgrade checks under the ledger's lock that the ledger is at
// the version before it with nothing unfinished, so no upgrade is applied twice. An upgrade that
// runs outside a transaction is recorded as started (`finished_at` NULL) before it runs and
// finished after, so one that fails partway is refused by every later deploy, never repeated.
async function applyUpgrades(tools, environment, pending, head) {
  const script = [
    "SET ROLE clockgrove_migrator;",
    "SET search_path = '';",
    "DO $$ BEGIN PERFORM pg_advisory_lock(hashtext('clockgrove_schema.upgrades')); END $$;",
  ];
  for (const upgrade of pending) {
    const check = `DO $$ BEGIN IF (SELECT max(version) FROM clockgrove_schema.upgrades) IS DISTINCT FROM ${upgrade.version - 1} OR EXISTS (SELECT FROM clockgrove_schema.upgrades WHERE finished_at IS NULL) THEN RAISE EXCEPTION 'clockgrove schema is not at version ${upgrade.version - 1}, so ${upgrade.name} cannot apply'; END IF; END $$;`;
    const values = `${upgrade.version}, ${literal(upgrade.name)}, ${literal(upgrade.sha256)}, ${head}`;
    const include = `\\i ${literal(upgrade.path)}`;
    const lock = ["BEGIN;", "LOCK TABLE clockgrove_schema.upgrades IN EXCLUSIVE MODE;", check];
    script.push(
      ...(upgrade.transaction
        ? [
            ...lock,
            include,
            `INSERT INTO clockgrove_schema.upgrades (version, upgrade, sha256, target) VALUES (${values});`,
            "COMMIT;",
          ]
        : [
            ...lock,
            `INSERT INTO clockgrove_schema.upgrades (version, upgrade, sha256, target, finished_at) VALUES (${values}, NULL);`,
            "COMMIT;",
            include,
            `UPDATE clockgrove_schema.upgrades SET finished_at = statement_timestamp() WHERE version = ${upgrade.version};`,
          ]),
    );
  }
  await run(tools.psql, ["--no-psqlrc", "--quiet", "--set=ON_ERROR_STOP=1", "--file=-"], {
    environment,
    input: `${script.join("\n")}\n`,
    timeoutMs: 300_000,
  });
}

// Drops every schema an earlier baseline created, named `clockgrove` or `clockgrove_…`, with all
// it holds: tables, functions, policies and the grants on them. Roles, the `vector` extension and
// the database itself stay. Run as `clockgrove_migrator`, which owns them; a schema it does not own
// stops the transaction.
const dropClockgroveSchemas = `DO $$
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

/** @param {{environment?: NodeJS.ProcessEnv, input?: string, timeoutMs?: number}} options */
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
