import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import { digest } from "../ci/evidence.mjs";
import {
  databaseCreateOptions,
  psql,
  psqlQuery,
  run,
  verifyPgvectorVersion,
  worldDatabaseSettings,
} from "./lib.mjs";

/** Each table of `schema` with its rows as text. One psql session reads them all, so the time follows
 * the rows, not one process start per table. */
async function schemaRows(tools, environment, schema) {
  const tables = (
    await psqlQuery(
      tools,
      environment,
      `SELECT tablename FROM pg_tables WHERE schemaname = '${schema}' ORDER BY tablename`,
    )
  )
    .trim()
    .split("\n");
  assert(tables[0], `${schema} has no tables`);
  const reads = tables.map((table) => {
    assert(/^[a-z_]+$/u.test(table), "unexpected canonical table");
    return `SELECT COALESCE(jsonb_agg(row_data ORDER BY row_data::text), '[]'::jsonb) FROM (SELECT to_jsonb(t) AS row_data FROM ${schema}."${table}" AS t) AS rows;`;
  });
  // jsonb text escapes its line breaks, so each table's answer is exactly one line.
  const rows = (await psqlQuery(tools, environment, reads.join("\n"))).trim().split("\n");
  assert.equal(rows.length, tables.length, `${schema} snapshot missed a table`);
  return tables.map((table, index) => [table, rows[index]]);
}

export async function canonicalSnapshot(tools, environment) {
  return JSON.stringify(await schemaRows(tools, environment, "clockgrove"));
}

// Native recovery compares Management authority as well as world history.
// Keep the delivered portable/restore receipt's comparison format unchanged.
export async function completeAuthoritySnapshot(tools, environment) {
  const rows = [];
  for (const schema of ["clockgrove", "clockgrove_management"])
    for (const [table, text] of await schemaRows(tools, environment, schema))
      rows.push([`${schema}.${table}`, text]);
  return JSON.stringify(rows);
}

// Schema ownership, forced tenant RLS and extension index policy as "t|t|t". Every clockgrove table
// with a tenant_id column must have row-level security enabled and forced; no table count is assumed.
export async function restoredSchemaPolicy(tools, environment) {
  return (
    await psqlQuery(
      tools,
      environment,
      `SELECT
      (SELECT nspowner = 'clockgrove_migrator'::regrole FROM pg_namespace WHERE nspname = 'clockgrove'),
      (SELECT count(*) > 0 AND bool_and(c.relrowsecurity AND c.relforcerowsecurity)
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'clockgrove' AND c.relkind IN ('r', 'p')
          AND EXISTS (SELECT 1 FROM pg_attribute a
                       WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)),
      NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexdef ILIKE '%USING hnsw%')`,
    )
  ).trim();
}

export async function withRestoredHistory(fixture, operation) {
  const { tools, environment, temporaryRoot } = fixture;
  // Named after the fixture's own database (`<copy>_restore` on the shared test server), so the
  // borrower drops it with that copy and no other borrower's restore shares its name.
  const destination = { ...environment, PGDATABASE: `${environment.PGDATABASE}_restore` };
  const admin = { ...environment, PGDATABASE: "postgres" };
  const dump = path.join(temporaryRoot, "private-history.dump");
  let created = false;
  try {
    const roles = (
      await psqlQuery(
        tools,
        admin,
        `SELECT
      (SELECT rolsuper FROM pg_roles WHERE rolname = 'clockgrove_admin'),
      (SELECT NOT rolsuper AND rolbypassrls AND NOT rolcanlogin FROM pg_roles WHERE rolname = 'clockgrove_migrator'),
      (SELECT NOT rolsuper AND NOT rolbypassrls AND NOT rolinherit FROM pg_roles WHERE rolname = 'clockgrove_runtime'),
      NOT pg_has_role('clockgrove_runtime', 'clockgrove_migrator', 'MEMBER')`,
      )
    ).trim();
    assert.equal(roles, "t|t|t|t", "destination cluster-global accepted roles missing");
    const before = await canonicalSnapshot(tools, environment);
    await run(tools.pg_dump, ["--format=custom", "--file", dump], { environment });
    await psql(
      tools,
      admin,
      `CREATE DATABASE ${destination.PGDATABASE} ${databaseCreateOptions};
      ${worldDatabaseSettings(destination.PGDATABASE)};`,
    );
    created = true;
    await run(tools.pg_restore, ["--exit-on-error", "--dbname", destination.PGDATABASE, dump], {
      environment: destination,
    });
    await verifyPgvectorVersion(tools, destination);
    assert.equal(
      await canonicalSnapshot(tools, destination),
      before,
      "restored canonical rows/bytes/hashes/receipts/heads/dispatches changed",
    );
    const policy = await restoredSchemaPolicy(tools, destination);
    assert.equal(policy, "t|t|t", "restore ownership/RLS/extension policy changed");
    assert.equal(
      (
        await psqlQuery(
          tools,
          { ...destination, PGUSER: "clockgrove_runtime" },
          "SELECT count(*) FROM clockgrove.events",
        )
      ).trim(),
      "0",
      "restored runtime leaked unscoped history",
    );
    await operation(destination, {
      canonicalDigest: digest(before),
      comparison: "exact-all-canonical-rows",
      roles,
      policy,
    });
    assert.equal(
      await canonicalSnapshot(tools, environment),
      before,
      "restore altered source history",
    );
  } finally {
    try {
      if (created) await psql(tools, admin, `DROP DATABASE ${destination.PGDATABASE};`);
    } finally {
      await rm(dump, { force: true });
    }
  }
}
