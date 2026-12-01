import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BackfillVerificationError,
  runBackfill,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/backfill.mjs";
import {
  applyMigrations,
  applySqlFile,
  repositoryRoot,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { type DatabaseFixture, truthOf } from "./world-fixture.js";

// RW-0209, plan §14 "during migration backfill and process restart": a data backfill resumes
// from its checkpoint and counts only once verified, and the migration path refuses a contract step
// (DELETE, TRUNCATE, DROP) that nobody declared, however the migration runs it.

/** 25 rows in batches of 10: two full batches and a short one that completes the backfill. */
const ROWS = 25;

/** A migrated database with `tables`, each of ROWS rows whose `digest` the backfill fills. */
async function seeded(fixture: DatabaseFixture, ...tables: string[]) {
  await applyMigrations(fixture.tools, fixture.environment);
  const sql = truthOf(fixture);
  for (const table of tables)
    await sql(`SET ROLE clockgrove_migrator;
      CREATE TABLE clockgrove.${table} (id text PRIMARY KEY, payload text NOT NULL, digest text);
      INSERT INTO clockgrove.${table}
        SELECT format('row-%s', lpad(n::text, 2, '0')), format('payload-%s', n), NULL
          FROM generate_series(1, ${ROWS}) AS n`);
  return sql;
}

/** Fills `digest` with the payload's `hash`; `verify` accepts only SHA-256. */
const digests = (table: string, hash = "sha256") => ({
  migration: "9001_payload_digests",
  key: table,
  batchSize: 10,
  step: (cursor: string, limit: number) => `UPDATE clockgrove.${table} AS t
      SET digest = encode(${hash}(convert_to(t.payload, 'UTF8')), 'hex')
    WHERE t.id IN (SELECT id FROM clockgrove.${table}
                    WHERE ${cursor} IS NULL OR id > ${cursor} ORDER BY id LIMIT ${limit})
    RETURNING t.id AS key`,
  verify: `NOT EXISTS (SELECT 1 FROM clockgrove.${table}
    WHERE digest IS DISTINCT FROM encode(sha256(convert_to(payload, 'UTF8')), 'hex'))`,
});

/** Every row as `id:digest`, the first `filled` rows with their SHA-256 hex computed here. */
const expectedRows = (filled: number) =>
  Array.from({ length: ROWS }, (_, index) => {
    const digest = createHash("sha256")
      .update(`payload-${index + 1}`)
      .digest("hex");
    return `row-${String(index + 1).padStart(2, "0")}:${index < filled ? digest : "-"}`;
  }).join(",");

const rowsOf = (sql: (query: string) => Promise<string>, table: string) =>
  sql(
    `SELECT string_agg(id || ':' || coalesce(digest, '-'), ',' ORDER BY id) FROM clockgrove.${table}`,
  );

const checkpointOf = async (sql: (query: string) => Promise<string>, key: string) => {
  const [value, verified] = (
    await sql(`SELECT checkpoint_value::text || '|' || (verified_at IS NOT NULL)
      FROM clockgrove.migration_backfill_checkpoints WHERE checkpoint_key = '${key}'`)
  ).split("|");
  return { value: JSON.parse(value!), verified: verified === "true" };
};

const complete = { cursor: "row-25", rows: 25, batches: 3, complete: true };

describe("migration backfills and contract steps", () => {
  it("resumes a backfill killed between batches and ends as an uninterrupted run", async () => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const sql = await seeded(fixture, "killed", "uninterrupted");
      const kill = () => {
        throw new Error("killed between batches");
      };
      await expect(
        runBackfill(fixture.tools, fixture.environment, digests("killed"), { afterBatch: kill }),
      ).rejects.toThrow("killed between batches");
      expect(await checkpointOf(sql, "killed")).toEqual({
        value: { cursor: "row-10", rows: 10, batches: 1, complete: false },
        verified: false,
      });
      expect(await rowsOf(sql, "killed")).toBe(expectedRows(10));
      // A new run reads only the checkpoint: it runs the two remaining batches.
      const resumed: unknown[] = [];
      const afterBatch = (checkpoint: unknown) => resumed.push(checkpoint);
      await runBackfill(fixture.tools, fixture.environment, digests("killed"), { afterBatch });
      expect(resumed).toEqual([
        { cursor: "row-20", rows: 20, batches: 2, complete: false },
        complete,
      ]);
      await runBackfill(fixture.tools, fixture.environment, digests("uninterrupted"));
      for (const table of ["killed", "uninterrupted"]) {
        expect(await rowsOf(sql, table)).toBe(expectedRows(ROWS));
        expect(await checkpointOf(sql, table)).toEqual({ value: complete, verified: true });
      }
    });
  }, 120_000);

  it("re-runs a completed, verified backfill as a no-op", async () => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const sql = await seeded(fixture, "verified");
      expect(await runBackfill(fixture.tools, fixture.environment, digests("verified"))).toEqual(
        complete,
      );
      const stored = `SELECT checkpoint_value::text || verified_at::text
        FROM clockgrove.migration_backfill_checkpoints WHERE checkpoint_key = 'verified'`;
      const before = await sql(stored);
      const batches: unknown[] = [];
      const afterBatch = (checkpoint: unknown) => batches.push(checkpoint);
      expect(
        await runBackfill(fixture.tools, fixture.environment, digests("verified"), { afterBatch }),
      ).toEqual(complete);
      expect(batches).toEqual([]);
      expect(await sql(stored)).toBe(before);
      expect(await rowsOf(sql, "verified")).toBe(expectedRows(ROWS));
    });
  }, 120_000);

  it("stops a backfill whose verification fails with BackfillVerificationError", async () => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const sql = await seeded(fixture, "wrong");
      await expect(
        runBackfill(fixture.tools, fixture.environment, digests("wrong", "sha224")),
      ).rejects.toThrow(new BackfillVerificationError("9001_payload_digests", "wrong"));
      expect(await checkpointOf(sql, "wrong")).toEqual({ value: complete, verified: false });
    });
  }, 120_000);

  it("resumes and verifies existing process deadlines after nullable expansion", async () => {
    const baseline = await mkdtemp(join(tmpdir(), "clockgrove-process-expand-"));
    try {
      const migrations = join(repositoryRoot, "db/migrations");
      for (const name of await readdir(migrations))
        if ((/^\d+.*\.sql$/.test(name) && name < "0048") || name === "contract-steps.json")
          await copyFile(join(migrations, name), join(baseline, name));
      await withDisposableDatabase(async (fixture: DatabaseFixture) => {
        await applyMigrations(fixture.tools, fixture.environment, { migrationDirectory: baseline });
        await applySqlFile(fixture.tools, fixture.environment, "db/fixtures/current-schema.sql");
        const sql = truthOf(fixture);
        await sql(`SET ROLE clockgrove_migrator;
          INSERT INTO clockgrove.timeline_partitions
            (tenant_id, world_id, timeline_id, partition_id, space_id)
          SELECT 'tenant-fixture', 'world-fixture', 'timeline-fixture',
            'process-' || lpad(n::text, 3, '0'), 'space-fixture' FROM generate_series(1, 101) n;
          INSERT INTO clockgrove.partition_states
            (tenant_id, world_id, timeline_id, partition_id, space_id, revision,
             covered_head_sequence, simulation_time, document_version, document, document_hash, state_hash)
          SELECT 'tenant-fixture', 'world-fixture', 'timeline-fixture',
            'process-' || lpad(n::text, 3, '0'), 'space-fixture', 0, 0, 0, 2,
            format(' ["record", [["state", ["record", [["processes", ["array", [
              ["record", [["nextAt", ["bigint", "%s"]]]]]]]]]]]]', 1000 + n)::jsonb,
            repeat('0', 64), repeat('0', 64) FROM generate_series(1, 101) n`);
        await copyFile(
          join(migrations, "0048_world_process_deadlines.sql"),
          join(baseline, "0048_world_process_deadlines.sql"),
        );
        await expect(
          applyMigrations(fixture.tools, fixture.environment, {
            migrationDirectory: baseline,
            backfillOptions: {
              afterBatch: () => {
                throw new Error("interrupted after expansion");
              },
            },
          }),
        ).rejects.toThrow("interrupted after expansion");
        expect(await checkpointOf(sql, "partition-process-deadlines")).toEqual({
          value: {
            cursor: '["tenant-fixture", "timeline-fixture", "process-100"]',
            rows: 100,
            batches: 1,
            complete: false,
          },
          verified: false,
        });
        expect(
          await sql(`SELECT count(next_process_due_at) FROM clockgrove.partition_states`),
        ).toBe("100");
        await applyMigrations(fixture.tools, fixture.environment, { migrationDirectory: baseline });
        expect(await checkpointOf(sql, "partition-process-deadlines")).toEqual({
          value: {
            cursor: '["tenant-fixture", "timeline-fixture", "process-101"]',
            rows: 101,
            batches: 2,
            complete: true,
          },
          verified: true,
        });
        expect(
          await sql(`SELECT count(*), min(next_process_due_at), max(next_process_due_at),
          bool_and(next_process_due_at = 1000 + right(partition_id, 3)::integer)
          FROM clockgrove.partition_states`),
        ).toBe("101|1001|1101|t");
      });
    } finally {
      await rm(baseline, { recursive: true, force: true });
    }
  }, 120_000);

  it("refuses undeclared DELETE, TRUNCATE and DROP migrations in every form and applies declared ones", async () => {
    const directory = await mkdtemp(join(tmpdir(), "clockgrove-contract-"));
    const purge = "clockgrove.purge_probe(): DELETE FROM clockgrove.probe WHERE id = 5";
    const migrations: Record<string, string> = {
      "0001_expand.sql": `CREATE TABLE clockgrove.probe (id integer);
        INSERT INTO clockgrove.probe SELECT generate_series(1, 5);`,
      "0002_delete.sql": "DELETE FROM clockgrove.probe WHERE id = 1;",
      "0003_with_delete.sql":
        "WITH gone AS (SELECT 2 AS id) DELETE FROM clockgrove.probe WHERE id IN (SELECT id FROM gone);",
      "0004_do_language.sql":
        "DO LANGUAGE plpgsql $$ BEGIN DELETE FROM clockgrove.probe WHERE id = 3; END $$;",
      "0005_execute.sql":
        "DO $$ BEGIN EXECUTE format($q$DELETE FROM clockgrove.%I WHERE id = 4$q$, 'probe'); END $$;",
      "0006_function.sql": `CREATE FUNCTION clockgrove.purge_probe() RETURNS void LANGUAGE sql
        AS $$ DELETE FROM clockgrove.probe WHERE id = 5 $$; SELECT clockgrove.purge_probe();`,
      // A routine an earlier migration created, called again.
      "0007_call.sql": "SELECT clockgrove.purge_probe();",
      // CALL holds its routine as a CallStmt, not a FuncCall.
      "0007a_procedure.sql": `CREATE PROCEDURE clockgrove.purge_procedure() LANGUAGE plpgsql
        AS $$ BEGIN DELETE FROM clockgrove.probe WHERE id = 6; END $$;
        CALL clockgrove.purge_procedure();`,
      // SQL assembled from pieces counts by the piece a destroying statement begins with.
      "0007b_pieces.sql":
        "DO $$ DECLARE t text := 'probe'; BEGIN EXECUTE 'DELETE FROM clockgrove.' || t || ' WHERE id = 7'; END $$;",
      // A piece that is the destroying word alone, its target appended at run time.
      "0007c_truncate_piece.sql":
        "DO $$ DECLARE t text := 'clockgrove.probe'; BEGIN EXECUTE 'TRUNCATE ' || t; END $$;",
      // A destroying piece anywhere in its tokens: here inside a CTE, not at the piece's start.
      "0007d_cte_piece.sql":
        "DO $$ DECLARE t text := 'probe'; BEGIN EXECUTE 'WITH gone AS (DELETE FROM clockgrove.' || t || ' WHERE id = 8 RETURNING 1) SELECT 1'; END $$;",
      // A piece that names a destroying routine before `(`.
      "0007e_routine_piece.sql":
        "DO $$ BEGIN EXECUTE 'SELECT clockgrove.' || 'purge_probe()'; END $$;",
      // An append-only table written without its schema, reached through search_path.
      "0007f_unqualified.sql": `CREATE TABLE clockgrove.snapshots (id integer);
        SET LOCAL search_path = clockgrove; UPDATE snapshots SET id = 1;`,
      "0008_truncate.sql": "TRUNCATE clockgrove.probe;",
      "0009_merge.sql":
        "MERGE INTO clockgrove.probe AS p USING (SELECT 5 AS id) AS s ON p.id = s.id WHEN MATCHED THEN DELETE;",
      "0010_type.sql": "ALTER TABLE clockgrove.probe ALTER COLUMN id TYPE bigint;",
      "0011_drop.sql": "DROP TABLE clockgrove.probe;",
    };
    const [rows, piece] = ["DELETE removes rows", "SQL assembled at run time: "];
    const destroys: Record<string, [string, string]> = {
      "0002_delete.sql": ["DELETE FROM clockgrove.probe WHERE id = 1", rows],
      "0003_with_delete.sql": [
        "WITH gone AS (SELECT 2 AS id) DELETE FROM clockgrove.probe WHERE id IN (SELECT id FROM gone)",
        rows,
      ],
      "0004_do_language.sql": ["DELETE FROM clockgrove.probe WHERE id = 3", rows],
      "0005_execute.sql": ["DELETE FROM clockgrove.%I WHERE id = 4", rows],
      "0006_function.sql": [purge, rows],
      "0007_call.sql": [purge, rows],
      "0007a_procedure.sql": [
        "clockgrove.purge_procedure(): DELETE FROM clockgrove.probe WHERE id = 6",
        rows,
      ],
      "0007b_pieces.sql": ["DELETE FROM clockgrove. …", piece + rows],
      "0007c_truncate_piece.sql": ["TRUNCATE …", `${piece}TRUNCATE removes every row`],
      "0007d_cte_piece.sql": ["WITH gone AS (DELETE FROM clockgrove. …", piece + rows],
      "0007e_routine_piece.sql": [purge, rows],
      "0007f_unqualified.sql": [
        "UPDATE snapshots SET id = 1",
        "UPDATE rewrites an append-only table",
      ],
      "0008_truncate.sql": ["TRUNCATE clockgrove.probe", "TRUNCATE removes every row"],
      "0009_merge.sql": [
        "MERGE INTO clockgrove.probe AS p USING (SELECT 5 AS id) AS s ON p.id = s.id WHEN MATCHED THEN DELETE",
        "MERGE … DELETE removes rows",
      ],
      "0010_type.sql": [
        "ALTER TABLE clockgrove.probe ALTER COLUMN id TYPE bigint",
        "ALTER COLUMN id TYPE rewrites every row",
      ],
      "0011_drop.sql": ["DROP TABLE clockgrove.probe", "DROP TABLE removes a table and its rows"],
    };
    for (const [name, sql] of Object.entries(migrations))
      await writeFile(join(directory, name), sql);
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const sql = truthOf(fixture);
      const apply = () =>
        applyMigrations(fixture.tools, fixture.environment, { migrationDirectory: directory });
      await expect(apply()).rejects.toThrow(
        [
          "contract-step check failed:",
          ...Object.entries(destroys).map(
            ([name, [statement, reason]]) =>
              `${name} is an undeclared contract step: ${statement} (${reason})`,
          ),
        ].join("\n"),
      );
      // Refused before the first migration: not even the migration table exists.
      expect(await sql("SELECT to_regclass('clockgrove.schema_migrations') IS NULL")).toBe("t");
      const declared = Object.fromEntries(
        Object.entries(destroys).map(([name, [statement]]) => [
          name,
          {
            sha256: createHash("sha256").update(migrations[name]!).digest("hex"),
            destroys: [statement],
            restorePoint: "a verified restore point of the disposable cluster",
            releaseApproval: "#832",
          },
        ]),
      );
      await writeFile(join(directory, "contract-steps.json"), JSON.stringify(declared));
      await apply();
      expect(
        await sql(`SELECT string_agg(migration_name, ',' ORDER BY migration_name)
          || '|' || (to_regclass('clockgrove.probe') IS NULL) FROM clockgrove.schema_migrations`),
      ).toBe(`${Object.keys(migrations).join(",")}|true`);
    }).finally(() => rm(directory, { recursive: true, force: true }));
  }, 120_000);

  it("classifies each destructive statement with its reason, leaves expansions alone and refuses SQL it cannot parse", async () => {
    const directory = await mkdtemp(join(tmpdir(), "clockgrove-classify-"));
    // Expansions, comments and literals that hold DELETE or DELETE FROM: none is a contract step. A
    // same-named CHECK in another schema, created later, leaves clockgrove.probe's unique constraint
    // index-backed; a renamed table keeps its constraints.
    const expand = `CREATE TABLE clockgrove.probe (id integer PRIMARY KEY, label text,
        CONSTRAINT probe_label_unique UNIQUE (label), CONSTRAINT probe_label_positive CHECK (id > 0));
      CREATE TABLE clockgrove.events (id integer, note text DEFAULT 'DELETE FROM'); -- DELETE nothing
      CREATE TYPE clockgrove.probe_kind AS ENUM ('kept'); /* DELETE FROM clockgrove.probe */
      CREATE INDEX probe_label ON clockgrove.probe (label) WHERE label <> 'DELETE FROM clockgrove.probe';
      ALTER TABLE clockgrove.probe ADD COLUMN note text NOT NULL DEFAULT 'never DELETE FROM it';
      ALTER TABLE clockgrove.probe ENABLE ROW LEVEL SECURITY;
      CREATE POLICY probe_read ON clockgrove.probe USING (label <> 'DELETE FROM clockgrove.probe');
      INSERT INTO clockgrove.probe (id, label) VALUES (1, 'we DELETE FROM nothing'), (2, 'kept');
      COMMENT ON TABLE clockgrove.probe IS 'Rows are never DELETEd by hand: DELETE FROM is reviewed';
      ALTER TABLE clockgrove.probe DROP CONSTRAINT probe_label_positive;
      CREATE SCHEMA clockgrove_other;
      CREATE TABLE clockgrove_other.probe (id integer, CONSTRAINT probe_label_unique CHECK (id > 0));
      CREATE TABLE clockgrove.renamed (id integer, CONSTRAINT renamed_id_check UNIQUE (id));
      ALTER TABLE clockgrove.renamed RENAME TO renamed2;`;
    const piece = "SQL assembled at run time: DROP CONSTRAINT may drop an index-backed constraint";
    // [migration, statement reported, reason, SQL written when it is not the statement]
    const destroys: [string, string, string, string?][] = [
      ["0002_delete.sql", "DELETE FROM clockgrove.probe WHERE id = 2", "DELETE removes rows"],
      [
        "0003_merge_delete.sql",
        "MERGE INTO clockgrove.probe AS p USING (SELECT 1 AS id) AS s ON p.id = s.id WHEN MATCHED AND p.id < 0 THEN DELETE",
        "MERGE … DELETE removes rows",
      ],
      [
        "0004_merge_update.sql",
        "MERGE INTO clockgrove.events AS e USING (SELECT 1 AS id) AS s ON e.id = s.id WHEN MATCHED THEN UPDATE SET note = ''",
        "MERGE … UPDATE rewrites an append-only table",
      ],
      [
        "0005_update.sql",
        "UPDATE clockgrove.events SET note = NULL",
        "UPDATE rewrites an append-only table",
      ],
      ["0006_truncate.sql", "TRUNCATE clockgrove.events", "TRUNCATE removes every row"],
      [
        "0007_type.sql",
        "ALTER TABLE clockgrove.probe ALTER COLUMN label TYPE varchar(80)",
        "ALTER COLUMN label TYPE rewrites every row",
      ],
      [
        "0008_drop_column.sql",
        "ALTER TABLE clockgrove.probe DROP COLUMN note",
        "DROP COLUMN removes note's data",
      ],
      [
        "0009_drop_constraints.sql",
        "ALTER TABLE clockgrove.probe DROP CONSTRAINT probe_label_unique, DROP CONSTRAINT probe_pkey",
        "DROP CONSTRAINT probe_label_unique drops an index-backed constraint; DROP CONSTRAINT probe_pkey drops an index-backed constraint",
      ],
      [
        "0009b_drop_renamed.sql",
        "ALTER TABLE clockgrove.renamed2 DROP CONSTRAINT renamed_id_check",
        "DROP CONSTRAINT renamed_id_check drops an index-backed constraint",
      ],
      ["0010_drop_type.sql", "DROP TYPE clockgrove.probe_kind", "DROP TYPE removes a type"],
      [
        "0011_replica.sql",
        "SET LOCAL session_replication_role = replica",
        "session_replication_role other than origin skips the immutability triggers",
      ],
      [
        "0011b_constraint_name_piece.sql",
        "ALTER TABLE clockgrove.probe DROP CONSTRAINT …",
        piece,
        "DO $$ DECLARE c text := 'probe_pkey'; BEGIN EXECUTE 'ALTER TABLE clockgrove.probe DROP CONSTRAINT ' || c; END $$",
      ],
      [
        "0011c_drop_constraint_piece.sql",
        "DROP CONSTRAINT probe_pkey …",
        piece,
        "DO $$ DECLARE t text := 'probe'; BEGIN EXECUTE 'ALTER TABLE clockgrove.' || t || ' DROP CONSTRAINT probe_pkey'; END $$",
      ],
      [
        "0011d_constraint_format.sql",
        "ALTER TABLE clockgrove.probe DROP CONSTRAINT %I",
        "DROP CONSTRAINT … (named at run time) may drop an index-backed constraint",
        "DO $$ DECLARE c text := 'probe_pkey'; BEGIN EXECUTE format('ALTER TABLE clockgrove.probe DROP CONSTRAINT %I', c); END $$",
      ],
      [
        "0012_drop_table.sql",
        "DROP TABLE clockgrove.probe",
        "DROP TABLE removes a table and its rows",
      ],
      ["0013_drop_schema.sql", "DROP SCHEMA clockgrove_probe", "DROP SCHEMA removes a schema"],
    ];
    await writeFile(join(directory, "0001_expand.sql"), expand);
    for (const [name, statement, , sql] of destroys)
      await writeFile(join(directory, name), `${sql ?? statement};`);
    await writeFile(join(directory, "0014_unparsable.sql"), "DELET FROM clockgrove.probe;");
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await expect(
        applyMigrations(fixture.tools, fixture.environment, { migrationDirectory: directory }),
      ).rejects.toThrow(
        [
          "contract-step check failed:",
          ...destroys.map(
            ([name, statement, reason]) =>
              `${name} is an undeclared contract step: ${statement} (${reason})`,
          ),
          '0014_unparsable.sql cannot be parsed, so it cannot be verified: syntax error at or near "DELET"',
        ].join("\n"),
      );
      // The expansions alone pass the check and apply.
      for (const name of [...destroys.map(([name]) => name), "0014_unparsable.sql"])
        await rm(join(directory, name));
      await applyMigrations(fixture.tools, fixture.environment, { migrationDirectory: directory });
      expect(
        await truthOf(fixture)("SELECT string_agg(label, ',' ORDER BY id) FROM clockgrove.probe"),
      ).toBe("we DELETE FROM nothing,kept");
    }).finally(() => rm(directory, { recursive: true, force: true }));
  }, 120_000);
});
