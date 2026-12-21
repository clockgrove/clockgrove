// Proves that the last released schema plus the pending upgrades in db/upgrades/ makes exactly the
// database the current baseline makes fresh: tables, columns, types, constraints, indexes,
// functions, triggers, policies and grants (`pg_dump --schema-only`), and the clockgrove roles'
// attributes and memberships. Each database gets a cluster of its own, so the roles are its own.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ownedSubprocess } from "../lib/subprocess.mjs";
import { applyMigrations, psqlQuery, repositoryRoot, startPostgresCluster } from "./lib.mjs";
import { baselineText, listUpgrades, releasedSchema } from "./upgrades.mjs";

const rolesQuery = `SELECT 'role ' || rolname || ' ' || concat_ws(' ', rolsuper, rolinherit,
         rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls, rolconnlimit,
         coalesce(array_to_string(rolconfig, ','), '-'))
    FROM pg_roles WHERE rolname LIKE 'clockgrove%'
  UNION ALL
  SELECT 'member ' || r.rolname || ' <- ' || m.rolname || ' by ' || g.rolname || ' '
         || concat_ws(' ', a.admin_option, a.inherit_option, a.set_option)
    FROM pg_auth_members a
    JOIN pg_roles r ON r.oid = a.roleid
    JOIN pg_roles m ON m.oid = a.member
    JOIN pg_roles g ON g.oid = a.grantor
   WHERE r.rolname LIKE 'clockgrove%' OR m.rolname LIKE 'clockgrove%'
  ORDER BY 1`;

/**
 * Throws, with an excerpt of the first difference, unless database A (`db/released/schema.sql` at
 * release.json `schemaVersion`, then upgraded in place by `applyMigrations`) and database B (the
 * current baseline applied fresh) have the same schema and clockgrove roles.
 */
export async function checkUpgradeEquivalence(dbDirectory = path.join(repositoryRoot, "db")) {
  const released = await releasedSchema(dbDirectory);
  const upgrades = await listUpgrades(dbDirectory);
  if (upgrades.length < released.schemaVersion)
    throw new Error(
      `db/released/release.json names schema version ${released.schemaVersion}, but db/upgrades/ holds ${upgrades.length} upgrades`,
    );
  const releasedDirectory = await mkdtemp(path.join(os.tmpdir(), "clockgrove-released-db-"));
  const clusters = [];
  try {
    await writeReleasedDbDirectory(releasedDirectory, dbDirectory, released, upgrades);
    const [a, b] = await Promise.all([startPostgresCluster(), startPostgresCluster()]);
    clusters.push(a, b);
    const [fixtureA, fixtureB] = [a.fixture("clockgrove"), b.fixture("clockgrove")];
    const pending = upgrades.length > released.schemaVersion;
    await Promise.all([
      (async () => {
        const created = await applyMigrations(fixtureA.tools, fixtureA.environment, {
          dbDirectory: releasedDirectory,
        });
        if (created !== "created") throw new Error(`released schema: applyMigrations ${created}`);
        if (pending) {
          const upgraded = await applyMigrations(fixtureA.tools, fixtureA.environment, {
            dbDirectory,
          });
          if (upgraded !== "upgraded")
            throw new Error(`upgrading the released schema: applyMigrations ${upgraded}`);
        }
      })(),
      applyMigrations(fixtureB.tools, fixtureB.environment, { dbDirectory }),
    ]);
    const [schemaA, schemaB, rolesA, rolesB] = await Promise.all([
      schemaDump(fixtureA),
      schemaDump(fixtureB),
      roleLines(fixtureA),
      roleLines(fixtureB),
    ]);
    assertSame("schema", schemaA, schemaB);
    assertSame("clockgrove roles", rolesA, rolesB);
    // With nothing pending, A was made from the released record alone; the tree must take it as is.
    if (!pending) {
      const outcome = await applyMigrations(fixtureA.tools, fixtureA.environment, { dbDirectory });
      if (outcome !== "unchanged")
        throw new Error(`the released schema at this version: applyMigrations ${outcome}`);
    }
  } finally {
    await Promise.all(clusters.map((cluster) => cluster.stop()));
    await rm(releasedDirectory, { recursive: true, force: true });
  }
}

// A db/ directory whose baseline is the released schema, split back into its files so its
// `baselineText` (and so the ledger's baseline digest) is exactly the released record's.
async function writeReleasedDbDirectory(target, dbDirectory, released, upgrades) {
  const headers = [...released.schemaText.matchAll(/(?:^|\n)-- db\/schema\/([^\n/]+\.sql)\n/gu)];
  if (headers.length === 0 || headers[0].index !== 0)
    throw new Error("db/released/schema.sql does not start with a -- db/schema/<file> header");
  await mkdir(path.join(target, "schema"));
  for (const [index, header] of headers.entries()) {
    const end = headers[index + 1]?.index ?? released.schemaText.length;
    const content = released.schemaText.slice(header.index + header[0].length, end);
    await writeFile(path.join(target, "schema", header[1]), content);
  }
  if ((await baselineText(target)) !== released.schemaText)
    throw new Error("db/released/schema.sql does not split back into its baseline files");
  await mkdir(path.join(target, "upgrades"));
  for (const upgrade of upgrades.slice(0, released.schemaVersion))
    await cp(upgrade.path, path.join(target, "upgrades", upgrade.name));
  await cp(path.join(dbDirectory, "released"), path.join(target, "released"), { recursive: true });
}

async function schemaDump(fixture) {
  const result = await ownedSubprocess(
    fixture.tools.pg_dump,
    ["--schema-only", "--no-password", fixture.database],
    { env: fixture.environment, timeoutMs: 120_000 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `pg_dump exited with ${result.status ?? result.signal}: ${result.stderr.trim()}`,
    );
  // `\restrict` carries a random key per dump.
  return result.stdout
    .split("\n")
    .filter(
      (line) =>
        line.trim() !== "" &&
        !line.startsWith("--") &&
        !line.startsWith("\\restrict") &&
        !line.startsWith("\\unrestrict"),
    );
}

async function roleLines(fixture) {
  return (await psqlQuery(fixture.tools, fixture.environment, rolesQuery))
    .split("\n")
    .filter((line) => line !== "");
}

function assertSame(subject, upgraded, fresh) {
  let start = 0;
  while (start < upgraded.length && start < fresh.length && upgraded[start] === fresh[start])
    start += 1;
  if (start === upgraded.length && start === fresh.length) return;
  let endUpgraded = upgraded.length;
  let endFresh = fresh.length;
  while (
    endUpgraded > start &&
    endFresh > start &&
    upgraded[endUpgraded - 1] === fresh[endFresh - 1]
  ) {
    endUpgraded -= 1;
    endFresh -= 1;
  }
  const limit = 20;
  const excerpt = [
    ...upgraded.slice(Math.max(0, start - 3), start).map((line) => `  ${line}`),
    ...upgraded.slice(start, Math.min(endUpgraded, start + limit)).map((line) => `- ${line}`),
    ...fresh.slice(start, Math.min(endFresh, start + limit)).map((line) => `+ ${line}`),
  ];
  throw new Error(
    `the released schema plus its upgrades differs from the baseline applied fresh (${subject}; - upgraded, + fresh):\n${excerpt.join("\n")}`,
  );
}
