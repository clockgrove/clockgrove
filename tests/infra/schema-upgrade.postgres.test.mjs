import path from "node:path";
import { expect, it } from "vitest";
import { migrationArguments, migrationFailure } from "../../scripts/ci/deploy.mjs";
import {
  applyMigrations,
  needsOwnDatabaseServer,
  psql,
  psqlQuery,
  schemaBaseline,
  scramVerifier,
  withDisposableDatabase,
} from "../../scripts/database/lib.mjs";
import { ownedSubprocess } from "../../scripts/lib/subprocess.mjs";
import { branch, checkout, main, useRepository } from "./fixtures/upgrade-branches.mjs";

needsOwnDatabaseServer("logs in as clockgrove_migrator and installs an event trigger");
useRepository();

it("rolls back a failed world upgrade, applies it once and refuses unknown history", async () => {
  const change = await branch(
    main,
    0,
    "mark-world",
    "19_feed_cursors.sql",
    (sql) => sql + "ALTER TABLE clockgrove.worlds ADD COLUMN marks int DEFAULT 0;\n",
    "ALTER TABLE clockgrove.worlds ADD COLUMN marks int DEFAULT 0; UPDATE clockgrove.worlds SET marks=marks+1;",
  );
  const target = await checkout(change);
  await withDisposableDatabase(async ({ tools, environment }) => {
    await applyMigrations(tools, environment);
    const current = await schemaBaseline();
    const execute = (sql) => psql(tools, environment, sql);
    const query = async (sql) => (await psqlQuery(tools, environment, sql)).trim();
    const stamp = () => query("SELECT obj_description('clockgrove'::regnamespace, 'pg_namespace')");
    await execute(
      "INSERT INTO clockgrove.tenants (tenant_id,display_name) VALUES ('t','kept'); INSERT INTO clockgrove.worlds (tenant_id,world_id,lifecycle_status) VALUES ('t','w','ready')",
    );
    const ledger = () => query("SELECT count(*) FROM clockgrove_release.named_upgrades");
    const marks = () =>
      query("SELECT to_jsonb(w)->>'marks' FROM clockgrove.worlds w WHERE world_id='w'");
    const deploy = (script = path.join(target, "scripts/database/migrate.mjs")) =>
      ownedSubprocess(process.execPath, [script, ...migrationArguments("development").slice(1)], {
        env: { ...environment, PGUSER: "clockgrove_migrator" },
      });
    await execute(`ALTER ROLE clockgrove_migrator LOGIN;
      ${environment.PGPASSWORD === undefined ? "" : `ALTER ROLE clockgrove_migrator PASSWORD '${scramVerifier(environment.PGPASSWORD)}';`}
      CREATE FUNCTION fail_stamp() RETURNS event_trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'stamp refused'; END $$;
      CREATE EVENT TRIGGER fail_stamp ON ddl_command_start WHEN TAG IN ('COMMENT') EXECUTE FUNCTION fail_stamp();`);
    const failed = await deploy();
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("stamp refused");
    expect(await stamp()).toBe(current.stamp);
    expect(await ledger()).toBe(String(current.upgrades.length));
    expect(await marks()).toBe("");
    await execute("DROP EVENT TRIGGER fail_stamp");
    const unknown = "f".repeat(64);
    // Hold the deployment lock until the migrator has read the starting stamp and queued behind us.
    const concurrent = execute(`BEGIN;
      SELECT pg_advisory_xact_lock(hashtext('clockgrove_release.named_upgrades'));
      DO $$ BEGIN
        WHILE NOT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory' AND NOT granted) LOOP
          PERFORM pg_sleep(0.01);
        END LOOP;
      END $$;
      COMMENT ON SCHEMA clockgrove IS 'clockgrove baseline sha256:${unknown}';
      COMMIT;`);
    await expect
      .poll(() =>
        query("SELECT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory' AND granted)"),
      )
      .toBe("t");
    const [raced] = await Promise.all([deploy(), concurrent]);
    expect(raced.status).not.toBe(0);
    expect(migrationFailure(raced.stderr)).toBe(
      `clockgrove schema changed during deployment: clockgrove baseline sha256:${unknown}`,
    );
    await execute(`COMMENT ON SCHEMA clockgrove IS '${current.stamp}'`);
    for (const operation of ["upgrade", "redeploy"]) {
      const result = await deploy();
      expect(result.status, `${operation} ${result.stderr}`).toBe(0);
      expect(await marks()).toBe("1");
      expect(await ledger()).toBe(String(current.upgrades.length + 1));
      expect(
        await query(
          "SELECT count(*) FROM clockgrove_release.named_upgrades WHERE name LIKE '%-mark-world.sql' AND stamp=obj_description('clockgrove'::regnamespace,'pg_namespace')",
        ),
      ).toBe("1");
    }
    const downgrade = await deploy(migrationArguments("development")[0]);
    expect(downgrade.status).not.toBe(0);
    expect(downgrade.stderr).toContain("another clockgrove schema");
    expect(await marks()).toBe("1");
    await execute(`COMMENT ON SCHEMA clockgrove IS 'clockgrove baseline sha256:${unknown}'`);
    const refused = await deploy();
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(unknown);
    expect(migrationFailure(refused.stderr)).toContain(unknown);
    expect(await stamp()).toBe(`clockgrove baseline sha256:${unknown}`);
  });
});
