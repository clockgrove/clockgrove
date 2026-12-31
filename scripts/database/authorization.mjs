import assertStrict from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { applyMigrations, applySqlFile, psql, psqlQuery } from "./lib.mjs";

const attackSuitePath = new URL("../../tests/database/authorization.sql", import.meta.url);

export async function seedAttackFixtures(tools, environment) {
  await psql(tools, environment, "ALTER ROLE clockgrove_runtime SET track_functions = 'all'");
  await applyMigrations(tools, environment);
  await applySqlFile(tools, environment, "tests/database/seed.sql");
  await applySqlFile(tools, environment, "tests/database/journal-fixture.sql");
  await applySqlFile(tools, environment, "tests/database/hostile-fixture.sql");
}

/** Throws unless every attack is refused and every table with row security is attacked. */
export async function runAttackSuite(tools, environment) {
  const [runtimeAttacks, readerAttacks] = (await readFile(attackSuitePath, "utf8")).split(
    "\n-- Ecology authenticator reader (separate login).\n",
  );
  assertStrict.ok(readerAttacks, "ecology reader authorization checks are missing");
  const runtime = await psqlQuery(
    tools,
    { ...environment, PGUSER: "clockgrove_runtime" },
    runtimeAttacks,
    { viaStdin: true },
  );
  const reader = await psqlQuery(
    tools,
    { ...environment, PGUSER: "clockgrove_world_reader" },
    readerAttacks,
    { viaStdin: true },
  );
  const result = runtime + reader;
  if (!result.includes("database_authorization_ok"))
    throw new Error(`database authorization checks did not complete: ${result.trim()}`);
}
