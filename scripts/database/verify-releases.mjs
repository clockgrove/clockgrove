import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ownedSubprocess } from "../lib/subprocess.mjs";
import {
  applyMigrations,
  psql,
  psqlQuery,
  repositoryRoot,
  withDisposableDatabase,
} from "./lib.mjs";

const registry = "db/migrations/releases.json";
const releases = JSON.parse(
  readFileSync(new URL("../../db/migrations/releases.json", import.meta.url), "utf8"),
);
const git = (...args) => execFileSync("git", args, { cwd: repositoryRoot });

function releaseTree(version) {
  if (version === 0)
    return {
      tree: "8dc71950fcbaba8f6e2e316a91a0926e727315a7:db/schema",
      baseline: releases[0].baseline,
    };
  // A commit can ship multiple files. Start at the last baseline that actually shipped.
  for (const commit of git("log", "--format=%H", "--", registry).toString().trim().split("\n")) {
    const history = JSON.parse(git("show", `${commit}:${registry}`).toString());
    if (
      history.length <= version + 1 &&
      history.at(-1).baseline === releases[history.length - 1].baseline
    )
      return { tree: `${commit}:db/schema`, baseline: history.at(-1).baseline };
  }
  throw new Error("previous schema release unavailable, db:verify needs full Git history");
}

export async function installReleasedSchema(tools, environment, version = 0) {
  const { tree, baseline } = releaseTree(version);
  const hash = createHash("sha256");
  const files = git("ls-tree", "-z", "--name-only", tree)
    .toString()
    .split("\0")
    .filter(Boolean)
    .sort();
  const statements = files.map((name) => {
    const sql = git("show", `${tree}/${name}`);
    hash.update(`${name}\0`).update(sql);
    return sql.toString();
  });
  const digest = hash.digest("hex");
  assert.equal(digest, baseline, "unregistered Git baseline");
  await psql(
    tools,
    environment,
    `CREATE EXTENSION vector;
SET ROLE clockgrove_migrator;
${statements.join("\n")}
COMMENT ON SCHEMA clockgrove IS 'clockgrove baseline sha256:${digest}';`,
    ["--single-transaction"],
  );
}

async function definition(tools, environment) {
  const dump = await ownedSubprocess(
    tools.pg_dump,
    ["--schema-only", "--create", "--restrict-key=clockgrove"],
    { env: environment },
  );
  assert.equal(dump.status, 0, dump.stderr);
  // pg_dump covers object ownership and ACLs but omits cluster-wide roles and memberships.
  const roles = await psqlQuery(
    tools,
    environment,
    `
    SELECT to_jsonb(r) - 'oid' FROM pg_roles r ORDER BY rolname;
    SELECT roleid::regrole::text, member::regrole::text, grantor::regrole::text, admin_option, inherit_option, set_option
      FROM pg_auth_members ORDER BY 1,2,3;`,
  );
  return roles + dump.stdout;
}

export async function verifyReleases(tools, environment) {
  const fresh = await definition(tools, environment);
  await withDisposableDatabase(async (previous) => {
    await installReleasedSchema(
      previous.tools,
      previous.environment,
      Math.max(0, releases.length - 2),
    );
    await applyMigrations(previous.tools, previous.environment);
    const upgraded = await definition(previous.tools, previous.environment);
    if (fresh !== upgraded) {
      const expected = fresh.split("\n");
      const actual = upgraded.split("\n");
      const line = expected.findIndex((text, i) => actual[i] !== text);
      assert.equal(
        actual[line < 0 ? expected.length : line],
        expected[line],
        "upgraded schema differs from fresh installation",
      );
    }
  });
}
