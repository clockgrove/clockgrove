import { spawnSync } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { migrationArguments } from "../../scripts/ci/deploy.mjs";
import {
  applyMigrations,
  databaseCreateOptions,
  needsOwnDatabaseServer,
  psql,
  psqlQuery,
  scramVerifier,
  withDisposableDatabase,
} from "../../scripts/database/lib.mjs";
import { stagingRecreatedNotice, upgradedInPlaceNotice } from "../../scripts/database/migrate.mjs";

needsOwnDatabaseServer("logs in as clockgrove_migrator, a cluster-wide role");

const repositoryDb = path.join(import.meta.dirname, "../../db");
const motto = "ALTER TABLE clockgrove.tenants ADD COLUMN motto text;\n";
const mottoIndex = "tenants_motto ON clockgrove.tenants (motto);\n";

// A copy of this tree's db/ as another release: `upgrades` are written to db/upgrades/, `baseline` is
// added to its db/schema/, and its release.json lists `versions` as released.
async function release(root, name, { upgrades = {}, baseline, versions = [0] } = {}) {
  const db = path.join(root, name);
  for (const part of ["schema", "upgrades", "released"])
    await cp(path.join(repositoryDb, part), path.join(db, part), { recursive: true });
  for (const [file, sql] of Object.entries(upgrades))
    await writeFile(path.join(db, "upgrades", file), sql);
  if (baseline) await writeFile(path.join(db, "schema", "23_motto.sql"), baseline);
  const record = { schemaVersion: 0, versions, upgrades: {} };
  await writeFile(path.join(db, "released/release.json"), JSON.stringify(record));
  return db;
}

// The deploy's database step, its exact command, run as the migration role (a non-superuser that
// owns the schemas, as on Neon); `db` stands for the db/ directory of the release being deployed.
it("upgrades an earlier released schema in place; refuses or, on staging, recreates any other", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "clockgrove-releases-"));
  try {
    const earlier = await release(root, "earlier");
    const nextUpgrades = {
      "0001-motto.sql": motto,
      "0002-motto-index.sql": `-- clockgrove:upgrade no-transaction\nCREATE INDEX CONCURRENTLY ${mottoIndex}`,
    };
    const next = await release(root, "next", {
      upgrades: nextUpgrades,
      baseline: `${motto}CREATE INDEX ${mottoIndex}`,
    });
    const first = await release(root, "first", {
      upgrades: { "0001-motto.sql": motto },
      baseline: motto,
    });
    // Its no-transaction 0002 builds the index, then fails: committed work, an unfinished row.
    const partial = await release(root, "partial", {
      upgrades: {
        "0001-motto.sql": motto,
        "0002-motto-index.sql": `-- clockgrove:upgrade no-transaction\nCREATE INDEX CONCURRENTLY ${mottoIndex}SELECT 1/0;\n`,
      },
    });
    // Version 0 claimed, with a baseline no release shipped.
    const tampered = await release(root, "tampered", { baseline: motto });
    const broken = await release(root, "broken", {
      upgrades: {
        "0001-broken.sql": "ALTER TABLE clockgrove.tenants ADD COLUMN broken text;\nSELECT 1/0;\n",
      },
    });
    await withDisposableDatabase(async ({ tools, environment }) => {
      await psql(
        tools,
        environment,
        `ALTER ROLE clockgrove_migrator LOGIN;
         ${environment.PGPASSWORD === undefined ? "" : `ALTER ROLE clockgrove_migrator PASSWORD '${scramVerifier(environment.PGPASSWORD)}';`}
         CREATE DATABASE second ${databaseCreateOptions};
         CREATE DATABASE third ${databaseCreateOptions};`,
      );
      const second = { ...environment, PGDATABASE: "second" };
      const deploy = (target, db, database = environment) => {
        const [script, ...args] = migrationArguments(target);
        return spawnSync(process.execPath, [script, ...args, ...(db ? [`--db=${db}`] : [])], {
          env: { ...database, PGUSER: "clockgrove_migrator" },
          encoding: "utf8",
        });
      };
      const refused = (result, found) => {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(`Error: the database holds ${found}`);
      };
      const state = async (database = environment) =>
        (
          await psqlQuery(
            tools,
            database,
            `SET ROLE clockgrove_migrator;
             SELECT (SELECT string_agg(version || ':' || upgrade, ',' ORDER BY version) FROM clockgrove_schema.upgrades)
                    || '|' || (SELECT count(*) FROM clockgrove.tenants WHERE tenant_id = 'tenant-kept')
                    || '|' || coalesce((SELECT string_agg(attname, ',' ORDER BY attname) FROM pg_attribute
                               WHERE attrelid = 'clockgrove.tenants'::regclass AND attname IN ('motto', 'broken')), '')`,
          )
        )
          .trim()
          .split("\n")
          .at(-1);

      // The earlier release, deployed fresh, holding data.
      await applyMigrations(tools, environment, { dbDirectory: earlier });
      await psql(
        tools,
        environment,
        "INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('tenant-kept', 'x');",
      );
      expect(await state()).toMatch(/^0:baseline\|1\|$/u);

      // A failing upgrade is rolled back: no ledger row, no column.
      const failed = deploy("production", broken);
      expect(failed.status).not.toBe(0);
      expect(failed.stderr).toContain("division by zero");
      expect(await state()).toMatch(/^0:baseline\|1\|$/u);

      // A no-transaction upgrade that fails partway is refused by every later deploy, never
      // repeated, and never read as the earlier release's schema; repaired by hand, next resumes.
      expect(deploy("production", partial).stderr).toContain("division by zero");
      const unfinished = "clockgrove schema version 2, with 0002-motto-index.sql started and never";
      refused(deploy("production", earlier), unfinished);
      refused(deploy("production", partial), unfinished);
      await psql(
        tools,
        environment,
        `SET ROLE clockgrove_migrator; DROP INDEX clockgrove.tenants_motto;
         DELETE FROM clockgrove_schema.upgrades WHERE finished_at IS NULL;`,
      );
      const upgraded = deploy("production", next);
      expect(upgraded.status, upgraded.stderr).toBe(0);
      expect(upgraded.stdout.split("\n")).toContain(upgradedInPlaceNotice(1, 2));
      expect(await state()).toBe("0:baseline,1:0001-motto.sql,2:0002-motto-index.sql|1|motto");
      const again = deploy("production", next);
      expect(again.status, again.stderr).toBe(0);
      expect(await state()).toBe("0:baseline,1:0001-motto.sql,2:0002-motto-index.sql|1|motto");

      // This tree is at version 0: the upgraded database is newer.
      refused(deploy("production"), "clockgrove schema version 2, newer");
      const recreated = deploy("staging");
      expect(recreated.status, recreated.stderr).toBe(0);
      expect(recreated.stdout.split("\n")).toContain(stagingRecreatedNotice);
      expect(await state()).toMatch(/^0:baseline\|0\|$/u);

      // Upgraded to version 1 by a build no release shipped (next's release.json lists only 0).
      await applyMigrations(tools, second, { dbDirectory: earlier });
      await applyMigrations(tools, second, { dbDirectory: first });
      refused(
        deploy("production", next, second),
        "clockgrove schema version 1, which no release shipped",
      );
      const third = { ...environment, PGDATABASE: "third" };
      await applyMigrations(tools, third, { dbDirectory: tampered });
      refused(deploy("production", next, third), "clockgrove schema version 0, whose recorded");
      await psql(
        tools,
        second,
        "SET ROLE clockgrove_migrator; DROP SCHEMA clockgrove_schema CASCADE;",
      );
      refused(deploy("production", next, second), "an unknown clockgrove schema (unversioned)");
      const staging = deploy("staging", next, second);
      expect(staging.status, staging.stderr).toBe(0);
      expect(staging.stdout.split("\n")).toContain(stagingRecreatedNotice);
      expect(await state(second)).toMatch(/^2:baseline\|0\|motto$/u);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
