// test-tier: 1
// test-seconds: 12.6
// test-claim: World databases disable JIT for every login on installation, upgrade, resume and copy.
// test-reason: Reads real PostgreSQL session defaults across database and server lifetimes.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import startSharedDatabaseServer from "../../packages/testkit/src/postgres.mjs";
import {
  applyMigrations,
  psql,
  psqlQuery,
  scramVerifier,
  withDisposableDatabase,
  withSavedDatabase,
} from "../../scripts/database/lib.mjs";
import { branch, checkout, main, run, useRepository } from "./fixtures/upgrade-branches.mjs";

useRepository();

async function checkLogins({ tools, environment }) {
  expect(
    (
      await psqlQuery(tools, environment, "SELECT source FROM pg_settings WHERE name = 'jit'")
    ).trim(),
  ).toBe("database");
  const users = JSON.parse(
    await psqlQuery(tools, environment, "SELECT json_agg(rolname) FROM pg_roles WHERE rolcanlogin"),
  );
  expect(users).toContain("clockgrove_admin");
  await Promise.all(
    users.map(async (PGUSER) => {
      const value = await psqlQuery(tools, { ...environment, PGUSER }, "SHOW jit");
      expect(value.trim(), PGUSER).toBe("off");
    }),
  );
  const local = {
    ...environment,
    PGUSER: "clockgrove_admin",
    PGOPTIONS: "-c role=clockgrove_mcp_secrets",
  };
  expect((await psqlQuery(tools, local, "SHOW jit")).trim()).toBe("off");
}

it("disables JIT for every login on a new local save and reapplies the default on resume", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "world-jit-"));
  const password = randomBytes(32).toString("hex");
  try {
    for (const resume of [false, true]) {
      await withSavedDatabase({ directory, password, resume })(
        async (fixture) => {
          const { tools, environment } = fixture;
          await applyMigrations(tools, environment);
          await checkLogins(fixture);
          if (!resume) await psql(tools, environment, "ALTER DATABASE clockgrove SET jit = on");
        },
        { deadlineMs: 60_000 }, // Tier 1 integration budget (docs/runbooks/testing.md).
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("disables JIT when the owner upgrades a released world with hosted logins", async () => {
  await withDisposableDatabase(
    async (fixture) => {
      const { tools, environment } = fixture;
      await applyMigrations(tools, environment);
      await psql(tools, environment, `ALTER DATABASE "${environment.PGDATABASE}" RESET jit`);
      const upgraded = await branch(
        main,
        0,
        "jit-probe",
        "19_feed_cursors.sql",
        (text) => text,
        "SELECT 1;",
      );
      const password =
        environment.PGPASSWORD === undefined
          ? ""
          : `PASSWORD '${scramVerifier(environment.PGPASSWORD)}'`;
      await psql(
        tools,
        environment,
        `
      ALTER ROLE clockgrove_migrator LOGIN ${password};
      ALTER ROLE clockgrove_mcp_secrets LOGIN ${password};
      CREATE ROLE clockgrove_research_executor LOGIN ${password};`,
      );
      await run(process.execPath, ["scripts/database/migrate.mjs", "--environment=development"], {
        cwd: await checkout(upgraded),
        env: { ...environment, PGUSER: "clockgrove_migrator" },
      });
      await checkLogins(fixture);
    },
    { settings: ["jit=on"] },
  );
});

it("disables JIT on shared copies before a borrower runs migrations", async () => {
  const stop = await startSharedDatabaseServer();
  try {
    await withDisposableDatabase(checkLogins, { template: { name: "jit", build: checkLogins } });
  } finally {
    await stop?.();
  }
});
