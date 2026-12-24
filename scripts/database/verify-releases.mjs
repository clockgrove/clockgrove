import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { baseCommit } from "../check-test-budget.mjs";
import { ownedSubprocess } from "../lib/subprocess.mjs";
import {
  applyMigrations,
  databaseCreateOptions,
  namedUpgrade,
  psql,
  psqlQuery,
  recordUpgrades,
  repositoryRoot,
  schemaStamp,
  upgradeSql,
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
 * A shallow checkout lacks the older ones: deepen the base's history from origin, without
 * credentials as hosted-qualification.mjs fetches, until `find` returns something.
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

const upgradesAt = (commit) => namesAt(`${commit}:${migrations}`).filter(isUpgrade);
const currentUpgrades = () =>
  readdirSync(path.join(repositoryRoot, migrations)).filter(isUpgrade).sort(byOrder);

/**
 * Every state of `main` that lacks an upgrade of this checkout, newest first, back to release 0:
 * one commit for each set of upgrades a deployed database can hold. Two upgrades can clash only on
 * a database that lacks both, runs them by name though they merged the other way round, or holds
 * rows that a later state's fixture lacks, so no state stands in for another.
 */
export function upgradeStarts() {
  const current = currentUpgrades();
  return fromMain((commits, complete) => {
    // Release 0 is the first commit with the registry; an older database is refused.
    const before = commits.findIndex((commit) => !git("ls-tree", commit, "--", registry).length);
    if (before < 0 && !complete) return undefined;
    const states = new Map();
    for (const commit of before < 0 ? commits : commits.slice(0, before)) {
      const held = upgradesAt(commit);
      const state = held.join();
      if (!states.has(state) && current.some((name) => !held.includes(name)))
        states.set(state, commit);
    }
    return [...states.values()];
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
  const stamp = schemaStamp(files);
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

/** Loads the rows `commit` of `main` kept as its representative world. */
const loadFixture = ({ tools, environment }, commit) =>
  psql(tools, environment, git("show", `${commit}:db/fixtures/current-schema.sql`).toString(), [
    "--single-transaction",
  ]);

/** Runs `names` as the deploy of `commit` of `main`, which holds them, did. */
async function deployAt({ tools, environment }, commit, names) {
  const pending = names.map((name) => [name, git("show", `${commit}:${migrations}/${name}`)]);
  const schema = `${commit}:db/schema`;
  const stamp = schemaStamp(
    namesAt(schema).map((name) => [name, git("show", `${schema}/${name}`)]),
  );
  const sql = upgradeSql(
    {
      numbered: pending
        .filter(([name]) => !namedUpgrade.test(name))
        .map(([name, bytes]) => [Number.parseInt(name, 10), bytes]),
      named: pending.filter(([name]) => namedUpgrade.test(name)),
    },
    stamp,
  );
  await psql(
    tools,
    environment,
    `SET ROLE clockgrove_migrator;\n${sql}\nCOMMENT ON SCHEMA clockgrove IS '${stamp}';`,
    ["--single-transaction"],
  );
}

/** Every row but the upgrade records, sorted; a time since `started` reads as `<now>`. */
async function rows({ tools, environment }, started) {
  const dump = await ownedSubprocess(
    tools.pg_dump,
    ["--data-only", "--exclude-schema=clockgrove_release", "--restrict-key=clockgrove"],
    { env: { ...environment, PGTZ: "UTC" } },
  );
  assert.equal(dump.status, 0, dump.stderr);
  let table = "";
  return dump.stdout
    .replace(/(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?)\+00/gu, (time, day, clock) =>
      Date.parse(`${day}T${clock}Z`) >= started ? "<now>" : time,
    )
    .split("\n")
    .map((line) => {
      if (line.startsWith("COPY ")) table = line.split(" ")[1];
      return `${table}: ${line}`;
    })
    .sort();
}

const advice =
  "An upgrade does not match db/schema, or undoes, needs or cannot run beside another one. Write this change's upgrade against main as it stands and name it with the current UTC minute, so it runs last (docs/runbooks/database.md).";

function assertSame(expected, actual, what, [left, right]) {
  const line = expected.findIndex((text, i) => actual[i] !== text);
  if (line < 0 && expected.length === actual.length) return;
  const at = line < 0 ? expected.length : line;
  assert.fail(`${what}\n  ${left} ${expected[at]}\n  ${right} ${actual[at]}`);
}

let replays = 0;

/**
 * Upgrades databases deployed from `commit`, with the rows it held, as this checkout's deploy does.
 * They are databases of `server`, beside the fresh installation `fresh` describes.
 */
async function verifyFrom(server, commit, fresh) {
  const from = `upgrading a database deployed from ${commit.slice(0, 8)}`;
  const base = baseCommit(repositoryRoot);
  const [held, merged] = [commit, base].map((at) => new Set(upgradesAt(at)));
  const pending = currentUpgrades().filter((name) => !held.has(name));
  const added = pending.findIndex((name) => !merged.has(name));
  // A new upgrade named before one on main: a database deployed in between runs them as they merged.
  const reordered = added >= 0 && pending.slice(added).some((name) => merged.has(name));
  const started = Date.now();
  const create = async (options) => {
    const database = `clockgrove_replay_${++replays}`;
    const { tools, environment } = server;
    await psql(tools, environment, `CREATE DATABASE ${database} ${options}`);
    return { tools, environment: { ...environment, PGDATABASE: database } };
  };
  const deploy = async (replay, between) => {
    const { tools, environment } = replay;
    try {
      if (between) await deployAt(replay, base, between);
      await applyMigrations(tools, environment);
    } catch (error) {
      throw new Error(`${from} failed: ${error.message}`, { cause: error });
    }
    const schema = await definition(tools, environment);
    return {
      schema: schema.replaceAll(environment.PGDATABASE, server.environment.PGDATABASE),
      rows: reordered ? await rows(replay, started) : [],
    };
  };
  const once = await create(databaseCreateOptions);
  await installSchemaAt(once.tools, once.environment, commit);
  await loadFixture(once, commit);
  // A copy, so that both hold the same generated ids.
  const twice = reordered
    ? await create(`TEMPLATE ${once.environment.PGDATABASE} OWNER clockgrove_migrator`)
    : undefined;
  const byName = await deploy(once);
  const byMerge =
    twice &&
    (await deploy(
      twice,
      pending.filter((name) => merged.has(name)),
    ));
  // Upgrade 3 added a column last that db/schema declares earlier, and is frozen: a database from
  // before it differs from a fresh one in the order of columns, and in nothing else.
  const lines = (schema) =>
    held.has("3.sql")
      ? schema.split("\n")
      : schema
          .split("\n")
          .map((line) => line.replace(/,$/u, ""))
          .sort();
  assertSame(
    lines(fresh),
    lines(byName.schema),
    `${from}: upgraded schema differs from fresh installation`,
    ["fresh:   ", "upgraded:"],
  );
  if (byMerge)
    assertSame(
      byMerge.rows,
      byName.rows,
      `${from}: its rows depend on whether it was also deployed from ${base.slice(0, 8)}`,
      ["deployed from both:", "deployed once:     "],
    );
  console.log(`${from.replace("upgrading", "upgraded")}: equals a fresh installation`);
}

// Decision: four databases at once, one per CPU of a CI runner.
const replaysAtOnce = 4;

export async function verifyReleases(tools, environment) {
  const fresh = await definition(tools, environment);
  const starts = upgradeStarts();
  // Main's upgrades were replayed when they merged: a change to neither the database nor its scripts
  // replays the newest alone.
  const paths = ["db", "scripts/database"];
  const changed =
    git("diff", "--name-only", baseCommit(repositoryRoot), "--", ...paths).length +
    git("ls-files", "--others", "--exclude-standard", "--", ...paths).length;
  if (changed === 0) starts.length = Math.min(starts.length, 1);
  const queue = starts.entries();
  const failures = [];
  await Promise.all(
    Array.from({ length: replaysAtOnce }, async () => {
      for (const [index, commit] of queue)
        await verifyFrom({ tools, environment }, commit, fresh).catch((error) => {
          failures[index] = error.message;
        });
    }),
  );
  const found = failures.filter(Boolean);
  assert(found.length === 0, `${found.join("\n")}\n${advice}`);
}
