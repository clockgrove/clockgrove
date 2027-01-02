import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadModule, scanSync } from "libpg-query";
import { dropClockgroveSchemas } from "../database/lib.mjs";
import { root } from "./evidence.mjs";

const { Client } = createRequire(path.join(root, "apps/runtime/package.json"))("pg");

export function databaseConnections(connections, database) {
  return Object.fromEntries(
    Object.entries(connections).map(([key, value]) => {
      const url = new URL(value);
      url.pathname = database;
      return [key, url.toString()];
    }),
  );
}

// Keep pg_restore's restriction guards and let psql send the SQL between them in
// one request. Only escape statement separators, never quoted bodies or comments.
// Scanner positions are UTF-8 byte offsets. COPY data never passes this way.
async function schemaBatch(sql) {
  await loadModule();
  const bytes = Buffer.from(sql);
  // psql meta-commands are outside the SQL grammar (a key can start with a digit).
  const masked = sql.replace(/^\\(?:un)?restrict [A-Za-z0-9]+$/gmu, (line) =>
    " ".repeat(line.length),
  );
  const separators = scanSync(masked).tokens.filter(({ text }) => text === ";");
  separators.pop(); // The last semicolon sends the batch before \unrestrict.
  const parts = [];
  let cursor = 0;
  for (const { start } of separators) {
    parts.push(bytes.subarray(cursor, start).toString(), "\\");
    cursor = start;
  }
  return parts.join("") + bytes.subarray(cursor).toString();
}

// The release lock serializes schema changes. Only the data snapshot needs to
// wait for the write fence. Build indexes, constraints, policies and triggers
// after COPY, in the same transaction as the rows they protect.
export async function prepareDatabase({
  source,
  destination,
  change,
  phase,
  work,
  migrationEnv,
  freeze,
}) {
  assert(source !== destination, "refusing to rebuild the serving database");
  assert.equal(migrationEnv.PGDATABASE, destination);
  const schema = path.join(work, "release.dump");
  const data = path.join(work, "release.sql");
  const psql = ["--no-psqlrc", "--set=ON_ERROR_STOP=1", "--single-transaction"];
  const reset = [
    ...psql,
    "--command=CREATE EXTENSION IF NOT EXISTS vector",
    `--command=${dropClockgroveSchemas}`,
  ];
  if (change === "recreate") {
    await phase("inactive database preparation", "psql", reset, { env: migrationEnv });
    return;
  }
  assert.equal(change, "upgrade");
  const dump = (name, ...args) =>
    phase(name, "pg_dump", ["--schema=clockgrove", "--schema=clockgrove_*", ...args], {
      env: { ...migrationEnv, PGDATABASE: source },
    });
  const section = async (name) =>
    schemaBatch(
      await phase(
        `database ${name}`,
        "pg_restore",
        ["--exit-on-error", `--section=${name}`, "--file=-", schema],
        { env: migrationEnv },
      ),
    );
  try {
    await dump("database schema", "--schema-only", "--format=custom", "--file", schema);
    const [before, after] = await Promise.all([section("pre-data"), section("post-data")]);
    await phase("inactive database preparation", "psql", [...reset, "--file=-"], {
      env: migrationEnv,
      input: before,
    });
    await freeze(source);
    await dump("database snapshot", "--data-only", "--file", data);
    await phase("database restore", "psql", [...psql, "--file", data, "--file=-"], {
      env: migrationEnv,
      input: after,
    });
  } finally {
    await Promise.all([schema, data].map((file) => rm(file, { force: true })));
  }
}

// Give a transient disconnect two more connections. Keep exclusive lock queues
// short for readers and let PostgreSQL cancel before the client gives up.
function recoveryClient(connectionString) {
  const recovery = new Client({
    connectionString,
    connectionTimeoutMillis: 5000,
    query_timeout: 5000,
    statement_timeout: 4000,
    lock_timeout: 500,
  });
  recovery.on("error", () => {});
  return recovery;
}

async function removeFence(connectionString, source, report) {
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const recovery = recoveryClient(connectionString);
    try {
      await recovery.connect();
      // Serialize with an in-flight COMMIT before looking up its function.
      await recovery.query(`BEGIN;
        SELECT pg_advisory_xact_lock_shared(hashtext('clockgrove.retire'))`);
      const { rows } = await recovery.query(
        "SELECT to_regnamespace('clockgrove') IS NOT NULL AS present",
      );
      assert(
        rows[0].present,
        `Worker rollback refused: database ${source} was emptied. Select the Worker on the serving database and redeploy the earlier version, or restore a backup.`,
      );
      await recovery.query(
        "DROP FUNCTION IF EXISTS clockgrove.reject_retired_write() CASCADE; COMMIT",
      );
      return;
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      if (attempt === attempts)
        assert.fail(
          `write fence may remain on database ${source} after ${attempts} attempts; check the serving binding before retrying`,
        );
    } finally {
      await recovery.end().catch(() => {});
    }
    await report(`retrying write fence removal on database ${source} after attempt ${attempt}`);
    // Space reconnects by one more lock wait each time.
    await delay(500 * attempt);
  }
}

/** Ends a fence's session once PostgreSQL has released its locks, so the next writer is not refused. */
async function endFence(client) {
  await client?.query("ROLLBACK; SELECT pg_advisory_unlock_all()").catch(() => {});
  await client?.end().catch(() => {});
}

export class ActivationUnknownError extends Error {}

/**
 * Begins a transaction that holds its locks while other steps work, however long they take. Hosted
 * PostgreSQL ends a session left idle in a transaction, Neon after 5 minutes.
 */
async function beginHolding(client) {
  await client.query("BEGIN");
  await client.query("SET LOCAL idle_in_transaction_session_timeout = 0");
}

async function installFence(client) {
  await beginHolding(client);
  await client.query("SELECT pg_advisory_lock(hashtext('clockgrove.retire'))");
  await client.query(`CREATE FUNCTION clockgrove.reject_retired_write() RETURNS trigger
  LANGUAGE plpgsql AS $body$
  BEGIN
    IF pg_catalog.pg_try_advisory_xact_lock_shared(pg_catalog.hashtext('clockgrove.retire')) THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'database retired by deployment' USING ERRCODE = '25006';
  END $body$;
  REVOKE ALL ON FUNCTION clockgrove.reject_retired_write() FROM PUBLIC;
  DO $freeze$
  DECLARE item record;
  BEGIN
    FOR item IN SELECT schemaname, tablename FROM pg_tables
        WHERE schemaname ~ '^clockgrove(_.*)?$' ORDER BY schemaname, tablename LOOP
      EXECUTE format('LOCK TABLE %I.%I IN SHARE ROW EXCLUSIVE MODE NOWAIT',
                     item.schemaname,item.tablename);
      EXECUTE format('CREATE TRIGGER reject_retired_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
                      ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_retired_write()',
                     item.schemaname,item.tablename);
    END LOOP;
  END $freeze$`);
}

async function markRetired(client) {
  await client?.query(`CREATE OR REPLACE FUNCTION clockgrove.reject_retired_write() RETURNS trigger
    LANGUAGE plpgsql AS $body$
    BEGIN
      RAISE EXCEPTION 'database retired by deployment' USING ERRCODE = '25006';
    END $body$`);
}

async function emptyEncryptedCopy(client) {
  // A source awaiting upgrade can predate encrypted journals.
  const { rows } = await client.query(`SELECT EXISTS (
          SELECT FROM pg_attribute WHERE attrelid = to_regclass('clockgrove.worlds')
          AND attname = 'encrypted_player_journal' AND NOT attisdropped
        ) AS supported`);
  if (!rows[0].supported) return;
  const worlds = await client.query(
    "SELECT EXISTS (SELECT FROM clockgrove.worlds WHERE encrypted_player_journal) AS eligible",
  );
  if (worlds.rows[0].eligible) await client.query(dropClockgroveSchemas);
}

export async function withReleaseLock(
  connectionString,
  operation,
  report = console.error,
  log = console.log,
) {
  // The cross-deploy lock always lives in the primary database. The table
  // locks must follow the live binding, which can point to either database.
  const client = new Client({ connectionString });
  let writer;
  let candidate;
  let frozenSource;
  let frozenAt;
  function finishFreeze() {
    if (frozenAt === undefined) return;
    log(`database writes frozen for ${Math.round(performance.now() - frozenAt)} ms`);
    frozenAt = undefined;
  }
  let locked = false;
  let lost = false;
  client.on("error", () => {
    lost = true;
  });
  try {
    await client.connect();
    await beginHolding(client);
    const result = await client.query(
      "SELECT pg_try_advisory_xact_lock(hashtext('clockgrove.deploy')) AS acquired",
    );
    assert(result.rows[0].acquired, "another release holds the database");
    locked = true;
    return await operation({
      async fenceCandidate(database) {
        const owner = databaseConnections({ owner: connectionString }, database).owner;
        candidate = recoveryClient(owner);
        await candidate.connect();
        await installFence(candidate);
        assert.equal((await candidate.query("COMMIT")).command, "COMMIT");
        return {
          verify: () => candidate.query("SELECT 1"),
          async retire() {
            await markRetired(candidate);
            await emptyEncryptedCopy(candidate);
          },
          async open() {
            // Once traffic is committed, cleanup failure cannot justify rollback.
            await endFence(candidate);
            candidate = undefined;
            finishFreeze();
            await removeFence(owner, database, report).catch(() =>
              report(
                `temporary write triggers remain on database ${database} until the next deploy`,
              ),
            );
          },
        };
      },
      async freeze(source) {
        frozenSource = source;
        const sourceConnection = databaseConnections({ owner: connectionString }, source).owner;
        writer = new Client({ connectionString: sourceConnection });
        writer.on("error", () => {
          lost = true;
        });
        await writer.connect();
        // Stage the fence before anyone queues behind our locks. pg_dump sees
        // only committed objects, so the candidate never inherits the triggers.
        await installFence(writer);
        frozenAt = performance.now();
      },
      // Expose the triggers while the session still owns the exclusive lock.
      // If this session dies before publication, writers can share the lock.
      async retireSource() {
        if (writer) assert.equal((await writer.query("COMMIT")).command, "COMMIT");
      },
      markRetired: () => markRetired(writer),
      async emptyRetiredSource(destination) {
        assert(writer && frozenSource !== destination, "expected a separate frozen database");
        await emptyEncryptedCopy(writer);
      },
      async resumeSource(source = frozenSource) {
        if (!source) return;
        // COMMIT may have succeeded even if its connection died before acknowledgement.
        await endFence(writer);
        writer = undefined;
        finishFreeze();
        const owner = databaseConnections({ owner: connectionString }, source).owner;
        await removeFence(owner, source, report);
      },
      async verify() {
        assert(!lost, "database release lock lost");
        await client.query("SELECT 1");
        await writer?.query("SELECT 1");
      },
    });
  } finally {
    await endFence(candidate);
    await endFence(writer);
    finishFreeze();
    // Wait for PostgreSQL to release the transaction lock before the next deploy can start.
    if (locked) await client.query("ROLLBACK").catch(() => {});
    await client.end().catch(() => {});
  }
}
