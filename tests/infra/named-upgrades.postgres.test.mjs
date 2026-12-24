// test-tier: 0
// test-seconds: 16
// test-claim: Two branches that each add a database upgrade merge in either order without a
//   conflict and pass the release check and db:verify, and a database kept from any commit gets
//   each upgrade once
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  databaseCreateOptions,
  needsOwnDatabaseServer,
  psql,
  psqlQuery,
  repositoryRoot,
  schemaBaseline,
  withDisposableDatabase,
} from "../../scripts/database/lib.mjs";
import { installReleasedSchema } from "../../scripts/database/verify-releases.mjs";
import {
  branch,
  checkout,
  main,
  merge,
  run,
  treeOf,
  verify,
} from "./fixtures/upgrade-branches.mjs";

needsOwnDatabaseServer("installs a released schema");

const appended = (sql) => (text) => `${text}${sql}`;
const cursors = "CREATE INDEX cursors_probe ON clockgrove.member_feed_cursors (tenant_id);\n";
const tickets = "CREATE INDEX tickets_probe ON clockgrove.media_desk_tickets (tenant_id);\n";
// Each appends to a tenant's name, so running one twice, or not at all, shows in the data.
const mark = (letter) =>
  `UPDATE clockgrove.tenants SET display_name = display_name || '${letter}';\n`;

it("merges two unrelated upgrades in either order and upgrades kept databases once", async () => {
  const [a, b] = await Promise.all([
    branch(main, 0, "index-cursors", "19_feed_cursors.sql", appended(cursors), cursors + mark("a")),
    branch(
      main,
      1,
      "index-tickets",
      "25_media_desk_tickets.sql",
      appended(tickets),
      tickets + mark("b"),
    ),
  ]);
  const orders = await Promise.all(
    [
      [a, b],
      [b, a],
    ].map(async ([first, second]) => {
      const before = await merge(main, first);
      return { before, merged: await merge(before, second) };
    }),
  );
  expect(treeOf(orders[0].merged)).toBe(treeOf(orders[1].merged));
  // Beside the checks below: each waits mostly on its own servers.
  const verifying = Promise.all(orders.map(({ before, merged }) => verify(before, merged)));
  const { upgrades } = await schemaBaseline();
  const target = await checkout(orders[0].merged);
  const deploy = (cwd, env) =>
    run(process.execPath, ["scripts/database/migrate.mjs", "--environment=development"], {
      cwd,
      env,
    });
  const numbered = JSON.parse(
    await readFile(path.join(repositoryRoot, "db/migrations/releases.json"), "utf8"),
  ).length;
  await withDisposableDatabase(async ({ tools, environment: server }) => {
    for (const [index, [from, name]] of [
      // Last deployed under the numbered scheme, then from main before both, after A and after B.
      [undefined, "kept-ab"],
      [main, "kept-ab"],
      [orders[0].before, "kept-b"],
      [orders[1].before, "kept-a"],
    ].entries()) {
      const database = { ...server, PGDATABASE: `kept_${index}` };
      await psql(tools, server, `CREATE DATABASE kept_${index} ${databaseCreateOptions}`);
      if (from === undefined) await installReleasedSchema(tools, database, numbered - 1);
      else await deploy(await checkout(from), database);
      const tenant =
        "INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('t', 'kept-')";
      await psql(tools, database, tenant);
      await deploy(target, database);
      await deploy(target, database);
      const kept = await psqlQuery(
        tools,
        database,
        `SELECT display_name, (SELECT count(*) FROM clockgrove_release.named_upgrades)
           FROM clockgrove.tenants WHERE tenant_id = 't'`,
      );
      expect(kept.trim()).toBe(`${name}|${upgrades.length + 2}`);
    }
  });
  const results = await verifying;
  for (const { passed, output } of results) expect(passed, output).toBe(true);
  // A merged last runs before B on an older database, so that order is replayed too.
  expect(results.map(({ output }) => output.match(/equals a fresh installation/gu).length)).toEqual(
    [1, 2],
  );
});
