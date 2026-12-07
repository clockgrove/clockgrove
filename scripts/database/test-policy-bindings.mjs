import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { applyMigrations, applySqlFile, psqlQuery, withDisposableDatabase } from "./lib.mjs";

// Learning's write-authority proof uses the full attack SQL without unrelated runtime journeys.
await withDisposableDatabase(async ({ tools, environment }) => {
  await applyMigrations(tools, environment);
  for (const fixture of ["seed.sql", "journal-fixture.sql", "hostile-fixture.sql"])
    await applySqlFile(tools, environment, `tests/database/${fixture}`);
  await psqlQuery(tools, environment, "ALTER ROLE clockgrove_runtime SET track_functions = 'all'");
  const result = await psqlQuery(
    tools,
    { ...environment, PGUSER: "clockgrove_runtime" },
    await readFile(new URL("../../tests/database/authorization.sql", import.meta.url), "utf8"),
    { viaStdin: true },
  );
  assert.ok(result.includes("database_authorization_ok"), "database authorization checks complete");
  const immutability = await readFile(
    new URL("../../tests/database/journal-immutability.sql", import.meta.url),
    "utf8",
  );
  for (const role of ["clockgrove_admin", "clockgrove_migrator", "clockgrove_runtime"]) {
    const proof = await psqlQuery(
      tools,
      environment,
      `BEGIN; SET LOCAL ROLE ${role};
      SELECT set_config('app.tenant_id', 'tenant-j-a', true);
      SELECT set_config('app.principal_id', 'principal-j-a', true);
      SELECT set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":["public_scene"]}', true);
      ${immutability}
      ROLLBACK;`,
      { viaStdin: true },
    );
    assert.ok(proof.includes("journal_immutability_ok"), `immutability as ${role}`);
  }
  console.log("Policy binding database authorization and immutability checks passed.");
});
