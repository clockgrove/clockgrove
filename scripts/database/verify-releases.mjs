import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { baseCommit } from "../check-test-budget.mjs";
import { ownedSubprocess } from "../lib/subprocess.mjs";
import {
  applyMigrations,
  namedUpgrade,
  psql,
  psqlQuery,
  recordUpgrades,
  repositoryRoot,
  schemaStamp,
  withDisposableDatabase,
} from "./lib.mjs";

const migrations = "db/migrations";
const registry = `${migrations}/releases.json`;
const releases = JSON.parse(readFileSync(path.join(repositoryRoot, registry), "utf8"));
const git = (...args) =>
  execFileSync("git", args, { cwd: repositoryRoot, maxBuffer: 64 * 1024 * 1024 });
const namesAt = (tree) =>
  git("ls-tree", "-z", "--name-only", tree).toString().split("\0").filter(Boolean).sort();
const isUpgrade = (name) => /^\d+\.sql$/u.test(name) || namedUpgrade.test(name);
const byOrder = (a, b) =>
  namedUpgrade.test(a) || namedUpgrade.test(b)
    ? namedUpgrade.test(a) - namedUpgrade.test(b) || (a < b ? -1 : 1)
    : Number.parseInt(a, 10) - Number.parseInt(b, 10);

export function isShallowCheckout() {
  return git("rev-parse", "--is-shallow-repository").toString().trim() === "true";
}

/**
 * What `find` returns for the commits of `main` that changed the database, newest first, starting
 * with the accepted base itself. Only its first-parent history represents deployed states.
 *
 * A pull request's checks share checks out only its merge commit's parents (quality.yml), so an
 * older commit is missing there: deepen the base's history from origin, without credentials as
 * hosted-qualification.mjs fetches, until `find` returns something.
 */
function fromMain(find) {
  const base = baseCommit(repositoryRoot);
  assert(base, "missing schema comparison base");
  for (let depth = 64; ; depth *= 2) {
    const commits = git("log", "--first-parent", "--format=%H", base, "--", migrations)
      .toString()
      .split("\n")
      .filter(Boolean);
    const shallow = isShallowCheckout();
    const found = find([...new Set([base, ...commits])], !shallow);
    if (found) return found;
    if (!shallow || depth > 8192)
      throw new Error("previous schema release unavailable, db:verify needs full Git history");
    execFileSync(
      "git",
      [
        "-c",
        "credential.helper=",
        "fetch",
        "--quiet",
        "--no-tags",
        `--depth=${depth}`,
        "origin",
        base,
      ],
      {
        cwd: repositoryRoot,
        stdio: ["ignore", "ignore", "inherit"],
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
    );
  }
}

/** The newest commit of `main` at numbered release `version`, before any named upgrade. */
function releaseCommit(version) {
  return fromMain((commits) =>
    commits.find((commit) => {
      if (!git("ls-tree", commit, "--", registry).length) return false;
      const history = JSON.parse(git("show", `${commit}:${registry}`).toString());
      return (
        history.length <= version + 1 &&
        !namesAt(`${commit}:${migrations}`).some((name) => namedUpgrade.test(name))
      );
    }),
  );
}

/**
 * The commits of `main` a database must upgrade from for every deployed one to end up the same.
 *
 * Merge order can differ from name order: a database deployed before both of two upgrades runs
 * them by name, one deployed between them by merge. So: `main` as it stands, and for each upgrade
 * there named after this change's first, the last commit that lacked it. Any older database has
 * the same upgrades left to run after those it shares with one of these. When the checkout adds
 * no upgrade to `main`, its newest one is replayed.
 */
export function upgradeStarts() {
  const current = readdirSync(path.join(repositoryRoot, migrations))
    .filter(isUpgrade)
    .sort(byOrder);
  return fromMain((commits, complete) => {
    const starts = [];
    let later;
    for (const commit of commits) {
      const held = new Set(namesAt(`${commit}:${migrations}`));
      if (later === undefined) {
        const first = current.findIndex((name) => !held.has(name));
        if (first < 0) continue;
        later = current.slice(first).filter((name) => held.has(name));
        starts.push(commit);
      } else if (later.some((name) => !held.has(name))) {
        later = later.filter((name) => held.has(name));
        starts.push(commit);
      }
      if (later.length === 0) return starts;
    }
    return complete && starts.length > 0 ? starts : undefined;
  });
}

/** Installs the schema as `commit` of `main` deployed it to a new database. */
export async function installSchemaAt(tools, environment, commit) {
  const read = (tree, names) => names.map((name) => [name, git("show", `${tree}/${name}`)]);
  const schema = `${commit}:db/schema`;
  const upgradeTree = `${commit}:${migrations}`;
  const files = read(schema, namesAt(schema));
  const names = namesAt(upgradeTree).filter((name) => namedUpgrade.test(name));
  const upgrades = read(upgradeTree, names);
  const stamp = schemaStamp(files, upgrades);
  if (upgrades.length === 0) {
    const { length } = JSON.parse(git("show", `${commit}:${registry}`).toString());
    assert.equal(
      stamp,
      `clockgrove baseline sha256:${releases[length - 1].baseline}`,
      "unregistered Git baseline",
    );
  }
  await psql(
    tools,
    environment,
    `CREATE EXTENSION vector;
SET ROLE clockgrove_migrator;
${files.map(([, sql]) => sql).join("\n")}
${recordUpgrades(upgrades, stamp)}
COMMENT ON SCHEMA clockgrove IS '${stamp}';`,
    ["--single-transaction"],
  );
}

export const installReleasedSchema = (tools, environment, version = 0) =>
  installSchemaAt(tools, environment, releaseCommit(version));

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

const advice =
  "An upgrade does not match db/schema, or undoes or needs another one. Write this change's upgrade against main as it stands and name it with the current UTC minute, so it runs last (docs/runbooks/database.md).";

export async function verifyReleases(tools, environment) {
  const fresh = await definition(tools, environment);
  for (const commit of upgradeStarts()) {
    const from = `upgrading a database deployed from ${commit.slice(0, 8)}`;
    await withDisposableDatabase(async (previous) => {
      await installSchemaAt(previous.tools, previous.environment, commit);
      try {
        await applyMigrations(previous.tools, previous.environment);
      } catch (error) {
        throw new Error(`${from} failed. ${advice}`, { cause: error });
      }
      const upgraded = await definition(previous.tools, previous.environment);
      if (fresh === upgraded) return;
      const expected = fresh.split("\n");
      const actual = upgraded.split("\n");
      const line = expected.findIndex((text, i) => actual[i] !== text);
      const at = line < 0 ? expected.length : line;
      assert.fail(
        `${from}: upgraded schema differs from fresh installation. ${advice}\n  fresh:    ${expected[at]}\n  upgraded: ${actual[at]}`,
      );
    });
    console.log(`${from.replace("upgrading", "upgraded")}: equals a fresh installation`);
  }
}
