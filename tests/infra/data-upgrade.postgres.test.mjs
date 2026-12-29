// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: An upgrade that changes only data runs once on staging, disposable and durable
//   databases and recreates none of them
import { expect, it } from "vitest";
import {
  databaseCreateOptions,
  needsOwnDatabaseServer,
  psql,
  psqlQuery,
  withDisposableDatabase,
} from "../../scripts/database/lib.mjs";
import { branch, checkout, main, run, useRepository } from "./fixtures/upgrade-branches.mjs";

needsOwnDatabaseServer("creates databases by fixed names");
useRepository();

it("keeps the rows of every environment under an unchanged db/schema", async () => {
  const rename = "UPDATE clockgrove.tenants SET display_name = display_name || '+';\n";
  const renamed = await branch(main, 1, "rename", "19_feed_cursors.sql", (text) => text, rename);
  const [before, after] = await Promise.all([checkout(main), checkout(renamed)]);
  await withDisposableDatabase(async ({ tools, environment: server }) => {
    for (const [name, args] of [
      ["staging", ["--environment=staging"]],
      ["disposable", ["--environment=preview", "--disposable"]],
      ["durable", ["--environment=production"]],
    ]) {
      const env = { ...server, PGDATABASE: name };
      await psql(tools, server, `CREATE DATABASE ${name} ${databaseCreateOptions}`);
      const deploy = async (cwd) =>
        (await run(process.execPath, ["scripts/database/migrate.mjs", ...args], { cwd, env }))
          .stdout;
      expect(await deploy(before), name).toContain("database schema: created");
      const tenant =
        "INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('t', 'kept')";
      await psql(tools, env, tenant);
      expect(await deploy(after), name).toContain("database schema: upgraded");
      expect(await deploy(after), name).toContain("database schema: unchanged");
      const kept = await psqlQuery(tools, env, "SELECT display_name FROM clockgrove.tenants");
      expect(kept.trim(), name).toBe("kept+");
      // Going back to a checkout without that upgrade: recreatable data stays, durable data refuses.
      const back = deploy(before);
      if (name === "durable") await expect(back).rejects.toThrow("another clockgrove schema");
      else expect(await back, name).toContain("database schema: unchanged");
    }
  });
});
