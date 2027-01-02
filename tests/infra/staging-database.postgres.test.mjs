import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { migrationArguments } from "../../scripts/ci/deploy.mjs";
import {
  applyMigrations,
  needsOwnDatabaseServer,
  psql,
  psqlQuery,
  scramVerifier,
  withDisposableDatabase,
} from "../../scripts/database/lib.mjs";
import { recreatedNotice, stagingRecreatedNotice } from "../../scripts/database/migrate.mjs";

needsOwnDatabaseServer("logs in as clockgrove_migrator, a cluster-wide role");

const refusal = "the database already holds another clockgrove schema";

// The deploy's database step, its exact command, run as the migration role (a non-superuser that
// owns the schemas, as on Neon) against a database holding an earlier baseline.
it("recreates a staging database holding another schema; development still refuses", async () => {
  await withDisposableDatabase(async ({ tools, environment }) => {
    await applyMigrations(tools, environment);
    await psql(
      tools,
      environment,
      `ALTER ROLE clockgrove_migrator LOGIN;
       ${environment.PGPASSWORD === undefined ? "" : `ALTER ROLE clockgrove_migrator PASSWORD '${scramVerifier(environment.PGPASSWORD)}';`}
       INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('tenant-staging', 'x');`,
    );
    const migrator = { ...environment, PGUSER: "clockgrove_migrator" };
    const deploy = (target, config) => {
      const [script, ...args] = migrationArguments(target, config);
      return spawnSync(process.execPath, [script, ...args], { env: migrator, encoding: "utf8" });
    };
    const state = async () =>
      (
        await psqlQuery(
          tools,
          environment,
          `SELECT (SELECT count(*) FROM pg_namespace WHERE nspname = 'clockgrove_retired')
                  || '|' || (SELECT count(*) FROM clockgrove.tenants WHERE tenant_id = 'tenant-staging')
                  || '|' || has_schema_privilege('clockgrove_runtime', 'clockgrove', 'USAGE')`,
        )
      ).trim();

    // The same baseline: staging does nothing extra and keeps its data.
    const same = deploy("staging");
    expect(same.status, same.stderr).toBe(0);
    expect(same.stdout).not.toContain(stagingRecreatedNotice);
    expect(await state()).toBe("0|1|true");

    // An earlier baseline: its stamp differs and it holds a schema the current one lacks.
    await psql(
      tools,
      environment,
      `COMMENT ON SCHEMA clockgrove IS 'clockgrove baseline sha256:earlier';
       CREATE SCHEMA clockgrove_retired AUTHORIZATION clockgrove_migrator;`,
    );
    const development = deploy("development");
    expect(development.status).not.toBe(0);
    expect(development.stderr).toContain(refusal);
    expect(await state()).toBe("1|1|true");

    const staging = deploy("staging");
    expect(staging.status, staging.stderr).toBe(0);
    expect(staging.stdout.split("\n")).toContain(stagingRecreatedNotice);
    expect(await state()).toBe("0|0|true");

    // Recreated from the current baseline: the next staging deploy leaves it as it is.
    const again = deploy("staging");
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).not.toContain(stagingRecreatedNotice);

    // Staging marked disposableData says so too: its line names the disposable data.
    await psql(
      tools,
      environment,
      "COMMENT ON SCHEMA clockgrove IS 'clockgrove baseline sha256:earlier';",
    );
    const marked = deploy("staging", { disposableData: true });
    expect(marked.status, marked.stderr).toBe(0);
    expect(marked.stdout.split("\n")).toContain(recreatedNotice("staging", true));
    expect(recreatedNotice("staging", true)).toContain(
      "the staging environment's data is disposable",
    );
  });
});
