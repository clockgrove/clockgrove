import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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

// Hold writes across the copy and cutover. A reader can keep playing back the old
// history, and a failed candidate never requires a restore over the serving DB.
export async function prepareDatabase({ source, destination, change, phase, work, migrationEnv }) {
  assert(source !== destination, "refusing to rebuild the serving database");
  assert.equal(migrationEnv.PGDATABASE, destination);
  const dump = path.join(work, "release.sql");
  try {
    const args = [
      "--no-psqlrc",
      "--set=ON_ERROR_STOP=1",
      "--single-transaction",
      "--command=CREATE EXTENSION IF NOT EXISTS vector",
      `--command=${dropClockgroveSchemas}`,
    ];
    if (change === "upgrade") {
      await phase(
        "database snapshot",
        "pg_dump",
        ["--schema=clockgrove", "--schema=clockgrove_*", "--file", dump],
        { env: { ...migrationEnv, PGDATABASE: source } },
      );
      args.push("--file", dump);
    } else assert.equal(change, "recreate");
    await phase("inactive database preparation", "psql", args, { env: migrationEnv });
  } finally {
    await rm(dump, { force: true });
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
        SELECT pg_advisory_xact_lock_shared(hashtext('clockgrove.retire'));
        DROP FUNCTION IF EXISTS clockgrove.reject_retired_write() CASCADE;
        COMMIT`);
      return;
    } catch {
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

export class ActivationUnknownError extends Error {}

async function installFence(client, temporary) {
  const allowAfterDisconnect = temporary
    ? `IF pg_catalog.pg_try_advisory_xact_lock_shared(pg_catalog.hashtext('clockgrove.retire')) THEN
         RETURN NULL;
       END IF;`
    : "";
  await client.query(`CREATE FUNCTION clockgrove.reject_retired_write() RETURNS trigger
  LANGUAGE plpgsql AS $body$
  BEGIN
    ${allowAfterDisconnect}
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

// Both the opener and a fresh observer take this lock. A lost COMMIT
// response must never send traffic back after candidate writes were possible.
async function candidateTransaction(connectionString, operation) {
  const client = recoveryClient(connectionString);
  try {
    await client.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('clockgrove.retire'))");
    const result = await operation(client);
    assert.equal((await client.query("COMMIT")).command, "COMMIT");
    return result;
  } finally {
    await client.end().catch(() => {});
  }
}

export async function withReleaseLock(connectionString, operation, report = console.error) {
  // The cross-deploy lock always lives in the primary database. The table
  // locks must follow the live binding, which can point to either database.
  const client = new Client({ connectionString });
  let writer;
  let frozenSource;
  let lost = false;
  client.on("error", () => {
    lost = true;
  });
  try {
    await client.connect();
    await client.query("BEGIN");
    const result = await client.query(
      "SELECT pg_try_advisory_xact_lock(hashtext('clockgrove.deploy')) AS acquired",
    );
    assert(result.rows[0].acquired, "another release holds the database");
    return await operation({
      async fenceCandidate(database) {
        const owner = databaseConnections({ owner: connectionString }, database).owner;
        await candidateTransaction(owner, (client) => installFence(client, false));
        return async () => {
          try {
            await candidateTransaction(owner, (client) =>
              client.query("DROP FUNCTION clockgrove.reject_retired_write() CASCADE"),
            );
          } catch (error) {
            const closed = await candidateTransaction(owner, async (client) => {
              const result = await client.query(
                "SELECT to_regprocedure('clockgrove.reject_retired_write()') IS NOT NULL AS closed",
              );
              return result.rows[0].closed;
            }).catch(() => {
              throw new ActivationUnknownError(
                `verify write access on database ${database} before recovery`,
              );
            });
            if (closed) throw error;
          }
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
        await writer.query("BEGIN");
        await writer.query("SELECT pg_advisory_lock(hashtext('clockgrove.retire'))");
        // Stage the fence before anyone queues behind our locks. pg_dump sees
        // only committed objects, so the candidate never inherits the triggers.
        await installFence(writer, true);
      },
      // Expose the triggers while the session still owns the exclusive lock.
      // If this session dies before publication, writers can share the lock.
      async retireSource() {
        if (writer) assert.equal((await writer.query("COMMIT")).command, "COMMIT");
      },
      async markRetired() {
        // Replace the function in one autocommit statement while still fenced.
        await writer?.query(`CREATE OR REPLACE FUNCTION clockgrove.reject_retired_write() RETURNS trigger
          LANGUAGE plpgsql AS $body$
          BEGIN
            RAISE EXCEPTION 'database retired by deployment' USING ERRCODE = '25006';
          END $body$`);
      },
      async resumeSource(source = frozenSource) {
        if (!source) return;
        // COMMIT may have succeeded even if its connection died before acknowledgement.
        await writer?.end().catch(() => {});
        writer = undefined;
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
    await writer?.end().catch(() => {});
    await client.end().catch(() => {});
  }
}
