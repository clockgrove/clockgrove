import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { migrationArguments, migrationFailure } from "../../scripts/ci/deploy.mjs";
import {
  needsOwnDatabaseServer,
  psql,
  psqlQuery,
  schemaBaseline,
  scramVerifier,
  withDisposableDatabase,
} from "../../scripts/database/lib.mjs";
import {
  installReleasedSchema,
  isShallowCheckout,
} from "../../scripts/database/verify-releases.mjs";
import { ownedSubprocess } from "../../scripts/lib/subprocess.mjs";

needsOwnDatabaseServer("logs in as clockgrove_migrator and installs an event trigger");
const releases = JSON.parse(
  readFileSync(new URL("../../db/migrations/releases.json", import.meta.url), "utf8"),
);

it("rolls back a failed deploy, applies each pending release once and refuses an unknown version", async () => {
  await withDisposableDatabase(async ({ tools, environment }) => {
    const current = await schemaBaseline();
    const start = isShallowCheckout() ? 3 : 0;
    await installReleasedSchema(tools, environment, start);
    const execute = (sql) => psql(tools, environment, sql);
    const query = async (sql) => (await psqlQuery(tools, environment, sql)).trim();
    const stamp = () => query("SELECT obj_description('clockgrove'::regnamespace, 'pg_namespace')");
    const deploy = () =>
      ownedSubprocess(process.execPath, migrationArguments("development"), {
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
    expect(await stamp()).toBe(`clockgrove baseline sha256:${releases[start].baseline}`);
    expect(await query("SELECT to_regclass('clockgrove_release.schema_upgrades') IS NULL")).toBe(
      "t",
    );
    await execute("DROP EVENT TRIGGER fail_stamp");
    const unknown = "f".repeat(64);
    // Hold the deployment lock until the migrator has read the starting stamp and queued behind us.
    const concurrent = execute(`BEGIN;
      SELECT pg_advisory_xact_lock(hashtext('clockgrove_release.schema_upgrades'));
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
    await execute(
      `COMMENT ON SCHEMA clockgrove IS 'clockgrove baseline sha256:${releases[start].baseline}'`,
    );
    for (const operation of ["upgrade", "redeploy"]) {
      const result = await deploy();
      expect(result.status, `${operation} ${result.stderr}`).toBe(0);
      expect(await stamp()).toBe(current.stamp);
      expect(
        await query(
          "SELECT version, digest FROM clockgrove_release.schema_upgrades ORDER BY version",
        ),
      ).toBe(
        releases
          .slice(start + 1)
          .map(({ upgrade }, i) => `${start + i + 1}|${upgrade}`)
          .join("\n"),
      );
      expect(
        await query("SELECT name, stamp FROM clockgrove_release.named_upgrades ORDER BY name"),
      ).toBe(current.upgrades.map(([name]) => `${name}|${current.stamp}`).join("\n"));
    }
    await execute(`COMMENT ON SCHEMA clockgrove IS 'clockgrove baseline sha256:${unknown}'`);
    const refused = await deploy();
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(unknown);
    expect(migrationFailure(refused.stderr)).toContain(unknown);
    expect(await stamp()).toBe(`clockgrove baseline sha256:${unknown}`);
  });
});
