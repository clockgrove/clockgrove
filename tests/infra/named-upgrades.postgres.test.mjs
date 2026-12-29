// test-tier: 1 (30s)
// test-reason: Starts a database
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
  useRepository,
  verify,
} from "./fixtures/upgrade-branches.mjs";

needsOwnDatabaseServer("installs a released schema");
useRepository();

const appended = (sql) => (text) => `${text}${sql}`;
const cursors = "CREATE INDEX cursors_probe ON clockgrove.member_feed_cursors (tenant_id);\n";
const tickets = "CREATE INDEX tickets_probe ON clockgrove.media_desk_tickets (tenant_id);\n";
// Each appends to its own tenant's name, so running one twice, or not at all, shows in the data.
const mark = (letter) =>
  `UPDATE clockgrove.tenants SET display_name = display_name || '${letter}' WHERE tenant_id = 'kept-${letter}';\n`;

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
      [undefined, "-a,-b"],
      [main, "-a,-b"],
      [orders[0].before, "-,-b"],
      [orders[1].before, "-a,-"],
    ].entries()) {
      const database = { ...server, PGDATABASE: `kept_${index}` };
      await psql(tools, server, `CREATE DATABASE kept_${index} ${databaseCreateOptions}`);
      if (from === undefined) await installReleasedSchema(tools, database, numbered - 1);
      else await deploy(await checkout(from), database);
      const tenant =
        "INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('kept-a', '-'), ('kept-b', '-')";
      await psql(tools, database, tenant);
      await deploy(target, database);
      await deploy(target, database);
      const kept = await psqlQuery(
        tools,
        database,
        `SELECT string_agg(display_name, ',' ORDER BY tenant_id),
                (SELECT count(*) FROM clockgrove_release.named_upgrades)
           FROM clockgrove.tenants WHERE tenant_id LIKE 'kept-_'`,
      );
      expect(kept.trim()).toBe(`${name}|${upgrades.length + 2}`);
    }
  });
  const results = await verifying;
  for (const { passed, output } of results) expect(passed, output).toBe(true);
  // Each replays from main as it stood before the second merge, and before both.
  for (const { output } of results)
    expect(output.match(/equals a fresh installation/gu)).toHaveLength(2);
});
