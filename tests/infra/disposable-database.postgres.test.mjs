import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  applyStage,
  assertProvisionableWorld,
  deployDatabase,
  recordDeploymentPhase,
} from "../../scripts/ci/deploy.mjs";
import { restrictedRoleKeys } from "../../scripts/database/deployment-roles.mjs";
import {
  needsOwnDatabaseServer,
  psql,
  psqlQuery,
  repositoryRoot,
  scramVerifier,
  withDisposableDatabase,
} from "../../scripts/database/lib.mjs";
import { recreatedNotice } from "../../scripts/database/migrate.mjs";
import { worldCloudCheck } from "../../scripts/world/cloud-check.mjs";
import { readWorld, readWorldEnvironment } from "../../scripts/world/repository.mjs";

needsOwnDatabaseServer("logs in as clockgrove_migrator, a cluster-wide role");

const { Client } = createRequire(path.join(repositoryRoot, "apps/runtime/package.json"))("pg");
const refusal = "the database already holds another clockgrove schema";
const scratch = await mkdtemp(path.join(os.tmpdir(), "clockgrove-disposable-world-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

// A world repository outside the checkout, pinned to it, deployed to its development environment.
async function scratchWorld() {
  const directory = path.join(scratch, "world");
  await cp(path.join(repositoryRoot, "worlds/fixture"), directory, { recursive: true });
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  await writeFile(path.join(directory, "CLOCKGROVE_COMMIT"), `${head.trim()}\n`);
  const world = await readWorld(directory);
  const unmarked = (await readWorldEnvironment(world, "development")).config;
  const file = path.join(directory, "deploy/environments/development.json");
  const json = JSON.parse(await readFile(file, "utf8"));
  const settings = {
    ...json,
    disposableData: true,
    privateWorlds: { worldsPerPerson: 5 },
    modelGateway: "vercel",
    playerWords: { allowanceMicrousd: 2_000_000 },
  };
  await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`);
  const marked = (await readWorldEnvironment(world, "development")).config;
  return { world, unmarked, marked, commit: head.trim() };
}

// The deploy's whole database step (role grants, migrations, isolation and identity checks, the
// world's provisioning) on a hosted-shape database: the migration role is a CREATEROLE member of
// neon_superuser but no superuser, and creates the restricted roles with generated passwords.
it("recreates a database holding an older schema for an environment marked disposableData and serves the world again; unmarked, it refuses", async () => {
  const { world, unmarked, marked, commit } = await scratchWorld();
  expect(unmarked.disposableData).toBeUndefined();
  expect(marked.disposableData).toBe(true);
  await withDisposableDatabase(async ({ tools, environment, database, withLoopbackTransport }) => {
    await psql(
      tools,
      environment,
      `DROP ROLE clockgrove_runtime, clockgrove_support, clockgrove_backup,
         clockgrove_management_reader, clockgrove_world_reader, clockgrove_guest_admission,
         clockgrove_mcp_secrets;
       CREATE ROLE neon_superuser NOLOGIN;
       ALTER ROLE clockgrove_migrator LOGIN CREATEROLE CREATEDB;
       ${environment.PGPASSWORD === undefined ? "" : `ALTER ROLE clockgrove_migrator PASSWORD '${scramVerifier(environment.PGPASSWORD)}';`}
       GRANT neon_superuser TO clockgrove_migrator;
       CREATE EXTENSION vector;`,
    );
    const migrationEnv = { ...environment, PGUSER: "clockgrove_migrator" };
    const state = async () =>
      (
        await psqlQuery(
          tools,
          environment,
          `SELECT (SELECT count(*) FROM pg_namespace WHERE nspname = 'clockgrove_retired')
                  || '|' || (SELECT count(*) FROM clockgrove.worlds)
                  || '|' || (SELECT string_agg(display_name, ',') FROM clockgrove.tenants)`,
        )
      ).trim();
    const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }).trim();
    const result = { phases: [] };
    const phase = (name, executable, args, options = {}) =>
      recordDeploymentPhase(result, { commit, tree }, name, executable, args, options);
    const generatedPasswords = () =>
      Object.fromEntries(restrictedRoleKeys.map((key) => [key, randomBytes(24).toString("hex")]));

    await withLoopbackTransport(async (port) => {
      const url = (role, password) =>
        `postgresql://${role}${password === undefined ? "" : `:${encodeURIComponent(password)}`}@127.0.0.1:${port}/${encodeURIComponent(database)}`;
      const deploy = async (config, rolePasswords) => {
        const logged = [];
        const outcome = await deployDatabase({
          phase,
          log: (line) => logged.push(line),
          config: {
            ...config,
            resources: {
              ...config.resources,
              database: { ...config.resources.database, database },
            },
          },
          target: "development",
          world,
          fixture: false,
          connections: {
            MIGRATION_DATABASE_URL: url("clockgrove_migrator", environment.PGPASSWORD),
            DATABASE_URL: url("clockgrove_runtime", rolePasswords.runtime),
            MANAGEMENT_DATABASE_URL: url("clockgrove_management_reader", rolePasswords.management),
            WORLD_AUTHORIZATION_DATABASE_URL: url(
              "clockgrove_world_reader",
              rolePasswords.worldAuthorization,
            ),
            GUEST_ADMISSION_DATABASE_URL: url(
              "clockgrove_guest_admission",
              rolePasswords.guestAdmission,
            ),
          },
          rolePasswords,
          migrationEnv,
        });
        return { outcome, logged };
      };

      // An older deploy left a world and a schema of an earlier baseline.
      const older = generatedPasswords();
      expect(await deploy(unmarked, older)).toEqual({ outcome: "provisioned", logged: [] });
      const applied = [];
      const plan = async (config) =>
        applyStage("provision", {
          work: scratch,
          planArgs: [],
          existingDatabase: {
            connectionString: url("clockgrove_migrator", environment.PGPASSWORD),
            pack: await assertProvisionableWorld(world.directory),
            target: "development",
            config,
          },
          review: () => {},
          phase: async (_name, _command, [action]) => {
            if (action === "apply") applied.push(action);
            return "{}";
          },
        });
      await plan(unmarked);
      expect(applied).toEqual(["apply"]);
      const manifest = path.join(world.directory, "manifest.json");
      const changed = JSON.parse(await readFile(manifest, "utf8"));
      changed.engineCompatibility = ">=1.0.0 <3.0.0";
      await writeFile(manifest, JSON.stringify(changed));
      const conflict = `Pack ${world.id} version ${world.packVersion} differs from the recorded provisioning case. Bump the pack version or recreate the environment's data only if marked disposable.`;
      await expect(plan(unmarked)).rejects.toThrow(conflict);
      await expect(plan(marked)).rejects.toThrow(conflict);
      expect(applied).toEqual(["apply"]);
      await writeFile(manifest, JSON.stringify({ ...changed, version: "2.0.0" }));
      const { localWorldSource } = await import("../../apps/runtime/local/world-pack.ts");
      const bumped = await localWorldSource(world.directory, "version-bump");
      await writeFile(manifest, JSON.stringify(bumped.manifest));
      await plan(unmarked);
      expect(applied).toEqual(["apply", "apply"]);
      await writeFile(manifest, JSON.stringify(changed));
      const unknown = `clockgrove baseline sha256:${"f".repeat(64)}`;
      await psql(
        tools,
        environment,
        `COMMENT ON SCHEMA clockgrove IS '${unknown}';
         ALTER TABLE clockgrove_birth.provisioning_cases RENAME TO retired_cases;`,
      );
      await expect(plan(unmarked)).rejects.toMatchObject({
        name: "AssertionError",
        message: `the database already holds another clockgrove schema: ${unknown}`,
      });
      expect(applied).toEqual(["apply", "apply"]);
      await psql(
        tools,
        environment,
        `ALTER TABLE clockgrove_birth.retired_cases RENAME TO provisioning_cases;
         COMMENT ON SCHEMA clockgrove IS 'clockgrove baseline sha256:earlier';
         CREATE SCHEMA clockgrove_retired AUTHORIZATION clockgrove_migrator;`,
      );
      expect(await state()).toBe(`1|1|${world.id}`);

      // Unmarked, the deploy refuses it at its migrations and leaves the database as it was.
      await expect(deploy(unmarked, generatedPasswords())).rejects.toThrow(refusal);
      expect(result.phases.at(-1).command).toEqual(["database migrations"]);
      expect(await state()).toBe(`1|1|${world.id}`);

      // Marked disposable, with the fresh role passwords a new deploy generates: recreated, logged
      // and the world provisioned again into the new schema.
      await plan(marked);
      expect(applied).toEqual(["apply", "apply", "apply"]);
      const fresh = generatedPasswords();
      const notice = recreatedNotice("development");
      expect(notice).toContain("database recreated");
      expect(notice).toContain("data is disposable");
      expect(await deploy(marked, fresh)).toEqual({ outcome: "provisioned", logged: [notice] });
      expect(await state()).toBe(`0|1|${world.id}`);
      // The recreated database has the environment's rule, so players can start worlds in it.
      expect(
        (
          await psqlQuery(
            tools,
            environment,
            `SELECT worlds_per_person || '|' || guest_idle_days || '|' || guest_limit
               FROM clockgrove_birth.world_start_rules JOIN clockgrove_birth.guest_limits USING (tenant_id)`,
          )
        ).trim(),
      ).toBe("5|14|1024");
      // And its players' own words are on, with the environment's allowance.
      expect(
        (
          await psqlQuery(
            tools,
            environment,
            `SELECT enabled || '|' || limit_microusd || '|' || spent_microusd
               FROM clockgrove.worlds JOIN clockgrove.referee_budgets USING (tenant_id, world_id)`,
          )
        ).trim(),
      ).toBe("true|2000000|0");

      // The served world: the runtime role, with its new password, reads it under its tenant context.
      const [tenant, worldId] = (
        await psqlQuery(
          tools,
          environment,
          "SELECT tenant_id || '|' || world_id FROM clockgrove.worlds",
        )
      )
        .trim()
        .split("|");
      const runtime = new Client({ connectionString: url("clockgrove_runtime", fresh.runtime) });
      await runtime.connect();
      try {
        await runtime.query(
          "SELECT set_config('app.tenant_id', $1, false), set_config('app.principal_id', 'principal-runtime', false)",
          [tenant],
        );
        const served = await runtime.query("SELECT tenant_id, world_id FROM clockgrove.worlds");
        expect(served.rows).toEqual([{ tenant_id: tenant, world_id: worldId }]);
      } finally {
        await runtime.end();
      }
      // No stale credential: the old runtime password no longer logs in. The socket transport
      // trusts every local connection, so only password authentication can show it.
      if (environment.PGPASSWORD !== undefined) {
        const stale = new Client({ connectionString: url("clockgrove_runtime", older.runtime) });
        stale.on("error", () => {});
        await expect(stale.connect()).rejects.toMatchObject({ code: "28P01" });
        await stale.end().catch(() => {});
      }

      // Recreated from the current baseline: the next marked deploy leaves it as it is.
      expect(await deploy(marked, generatedPasswords())).toEqual({
        outcome: "present",
        logged: [],
      });
      expect(await state()).toBe(`0|1|${world.id}`);
    });
  });
  // The deployed environment's cloud check passes for the marked configuration.
  expect((await worldCloudCheck(world, "development")).environment).toBe("development");
});
