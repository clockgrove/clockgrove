import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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

const fixture = "db/fixtures/current-schema.sql";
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
 * Fetches `commit` from origin to `depth`. Git lets one process at a time change how deep a checkout
 * is and fails any other at once, so wait while a check running beside this one does it.
 */
export function deepen(root, commit, depth, waitMs = 60_000) {
  const fetch = ["fetch", "--quiet", "--no-tags", `--depth=${depth}`, "origin", commit];
  for (const until = Date.now() + waitMs; ; ) {
    const { status, stderr, error } = spawnSync("git", ["-c", "credential.helper=", ...fetch], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
    });
    if (error) throw error;
    if (status === 0) return;
    if (!/shallow\.lock|shallow file has changed/u.test(stderr) || Date.now() > until)
      throw new Error(`git fetch of ${commit} failed: ${stderr.trim()}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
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
    deepen(repositoryRoot, base, depth);
  }
}

/** The newest commit of `main` at numbered release `version`, before any named upgrade. */
export function releaseCommit(version) {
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

// Adjacent deployments share most SQL files. Keep their exact bytes once per replay run,
// but take the names and order from each deployment's own tree.
function sqlAt(tree, blobs, include = () => true) {
  const files = git("ls-tree", "-z", "--format=%(objectname) %(path)", tree)
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const space = entry.indexOf(" ");
      return [entry.slice(space + 1), entry.slice(0, space)];
    });
  return files
    .filter(([name]) => include(name))
    .sort(([a], [b]) => order(a, b))
    .map(([name, oid]) => {
      if (!blobs.has(oid)) blobs.set(oid, git("cat-file", "blob", oid));
      return [name, blobs.get(oid)];
    });
}

// Historical schemas grant to retired roles. Keep a non-login placeholder on the
// replay server, common to the fresh and upgraded databases for role comparison.
async function historicalRoles(tools, environment) {
  await psql(
    tools,
    environment,
    `DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clockgrove_world_reader') THEN
        CREATE ROLE clockgrove_world_reader NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clockgrove_guest_admission') THEN
        CREATE ROLE clockgrove_guest_admission NOLOGIN;
      END IF;
    END $$`,
  );
}

/** Installs the schema as `commit` of `main` deployed it to a new database. */
export async function installSchemaAt(tools, environment, commit, blobs = new Map()) {
  if (!blobs.size) await historicalRoles(tools, environment);
  const files = sqlAt(`${commit}:db/schema`, blobs);
  const upgrades = sqlAt(`${commit}:${migrations}`, blobs, (name) => namedUpgrade.test(name));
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
      FROM pg_auth_members ORDER BY 1,2,3;
    -- The event types a schema file and its upgrade each enter: rows, so no part of the dump.
    SELECT 'event type', event_type, use FROM clockgrove.event_type_uses ORDER BY 2,3;
    SELECT 'cognitive event type', event_type, schema_version, subject
      FROM clockgrove.cognitive_event_types ORDER BY 2;`,
  );
  return roles + dump.stdout;
}

/** Loads the rows `commit` of `main` kept as its representative world. */
const loadFixture = ({ tools, environment }, commit) =>
  psql(tools, environment, git("show", `${commit}:${fixture}`).toString(), [
    "--single-transaction",
  ]);

/** Runs `names` as the deploy of `commit` of `main`, which holds them, did. */
async function deployAt({ tools, environment }, commit, names, blobs) {
  const pending = names.map((name) => [name, git("show", `${commit}:${migrations}/${name}`)]);
  const stamp = schemaStamp(sqlAt(`${commit}:db/schema`, blobs));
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

const timestamp = /(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d(?:\.\d+)?)\+00(?::00)?/gu;

/** Every row but the upgrade records, each with its times apart, in an order no time decides. */
async function rows({ tools, environment }) {
  const dump = await ownedSubprocess(
    tools.pg_dump,
    ["--data-only", "--exclude-schema=clockgrove_release", "--restrict-key=clockgrove"],
    { env: { ...environment, PGTZ: "UTC" } },
  );
  assert.equal(dump.status, 0, dump.stderr);
  let table = "";
  return dump.stdout
    .split("\n")
    .map((line) => {
      if (line.startsWith("COPY ")) table = line.split(" ")[1];
      const text = `${table}: ${line}`;
      const times = [...text.matchAll(timestamp)].map(([, day, clock]) => `${day}T${clock}Z`);
      return { text, times, rest: text.replace(timestamp, "<time>") };
    })
    .sort((a, b) => order(a.rest, b.rest) || order(a.text, b.text));
}
const order = (a, b) => (a < b ? -1 : Number(a > b));

/**
 * Whether two replays, each `{ rows, deploys }`, wrote the same row. Their clocks differ, so a time
 * may also be equally far from a deploy of each: five minutes after one is not twenty after the
 * other. `deploys` holds when each deploy started and ended; a time from before them is a kept one.
 */
const sameRow = (one, other) => (a, b) =>
  a?.rest === b?.rest &&
  a.times.every((time, i) => {
    if (time === b.times[i]) return true;
    const [left, right] = [Date.parse(time), Date.parse(b.times[i])];
    if (left < one.deploys[0][0] || right < other.deploys[0][0]) return false;
    return one.deploys.some(([start, end]) =>
      other.deploys.some(
        ([otherStart, otherEnd]) =>
          left - end <= right - otherStart && right - otherEnd <= left - start,
      ),
    );
  });

const advice =
  "An upgrade does not match db/schema, or undoes, needs or cannot run beside another one. Write this change's upgrade against main as it stands and name it with the current UTC minute, so it runs last (docs/runbooks/database.md).";

function assertSame(expected, actual, what, [left, right], same = (a, b) => a === b) {
  const length = Math.max(expected.length, actual.length);
  for (let at = 0; at < length; at++)
    if (!same(expected[at], actual[at])) {
      const [a, b] = [expected[at], actual[at]].map((line) => line?.text ?? line);
      assert.fail(`${what}\n  ${left} ${a}\n  ${right} ${b}`);
    }
}

let replays = 0;

/**
 * Upgrades databases deployed from `commit`, empty and with the rows it held, as this checkout's
 * deploy does. `later` are the states of `main` after it, one of which may have been deployed in
 * between. The databases are on `server`, beside the fresh installation `fresh` describes.
 */
async function verifyFrom(server, commit, later, fresh) {
  const { tools } = server;
  const from = `upgrading a database deployed from ${commit.slice(0, 8)}`;
  const [held, merged] = [commit, baseCommit(repositoryRoot)].map((at) => new Set(upgradesAt(at)));
  const pending = currentUpgrades().filter((name) => !held.has(name));
  const added = pending.findIndex((name) => !merged.has(name));
  // Upgrades on main that a new one is named before. A database deployed in between ran some of
  // them first, over other rows. A state with none of them runs the rest in the same order anyway.
  const overtaken = added < 0 ? [] : pending.slice(added).filter((name) => merged.has(name));
  // The queue assigns starts newest first. Claim fixtures before the first await so worker
  // timing cannot pick an older start. A start may qualify for only some intermediate states.
  const candidates = later.filter(({ names }) => overtaken.some((name) => names.includes(name)));
  let blob;
  const between = candidates.filter(({ fixtures }) => {
    blob ??= git("rev-parse", `${commit}:${fixture}`).toString().trim();
    if (fixtures.has(blob)) return false;
    fixtures.add(blob);
    return true;
  });
  // Upgrade 3 added a column last that db/schema declares earlier, and is frozen: a database from
  // before it differs from a fresh one in the order of columns, and in nothing else.
  const lines = (schema) =>
    held.has("3.sql")
      ? schema.split("\n")
      : schema
          .split("\n")
          .map((line) => line.replace(/,$/u, ""))
          .sort();

  const databases = [];
  const completed = [];
  const create = async (options) => {
    const database = `clockgrove_replay_${++replays}`;
    await psql(tools, server.environment, `CREATE DATABASE ${database} ${options}`);
    databases.push(database);
    return { tools, environment: { ...server.environment, PGDATABASE: database } };
  };
  const copy = ({ environment }) =>
    create(`TEMPLATE ${environment.PGDATABASE} OWNER clockgrove_migrator`);

  /** Deploys this checkout to a copy of `start`, after `state` of main when there is one. */
  const replay = async (start, which, { commit: state, names } = {}) => {
    const how = state ? `${which}, then from ${state.slice(0, 8)}` : which;
    const target = await copy(start);
    const deploys = [];
    const timed = async (deploy) => {
      const began = Date.now();
      await deploy();
      deploys.push([began, Date.now()]);
    };
    try {
      if (state)
        await timed(() =>
          deployAt(
            target,
            state,
            names.filter((name) => !held.has(name)).sort(byOrder),
            server.blobs,
          ),
        );
      await timed(() => applyMigrations(tools, target.environment));
    } catch (error) {
      throw new Error(`${from} failed (${how}): ${error.message}`, { cause: error });
    }
    const schema = await definition(tools, target.environment);
    assertSame(
      lines(fresh),
      lines(schema.replaceAll(target.environment.PGDATABASE, () => server.environment.PGDATABASE)),
      `${from}: upgraded schema differs from fresh installation (${how})`,
      ["fresh:   ", "upgraded:"],
    );
    completed.push(how);
    return { rows: between.length > 0 ? await rows(target) : [], deploys };
  };

  const empty = await create(databaseCreateOptions);
  await installSchemaAt(tools, empty.environment, commit, server.blobs);
  // Copies of one database hold the same generated ids.
  const kept = await copy(empty);
  await loadFixture(kept, commit);
  for (const [start, which] of [
    [empty, "empty"],
    [kept, "with rows"],
  ]) {
    const once = await replay(start, which);
    for (const state of between) {
      const twice = await replay(start, which, state);
      assertSame(
        twice.rows,
        once.rows,
        `${from}: its rows depend on whether it was also deployed from ${state.commit.slice(0, 8)} (${which})`,
        ["deployed from both:", "deployed once:     "],
        sameRow(twice, once),
      );
    }
  }
  for (const database of databases)
    await psql(tools, server.environment, `DROP DATABASE ${database}`);
  console.log(
    `${from.replace("upgrading", "upgraded")}: equals a fresh installation (${completed.join("; ")})`,
  );
}

// Decision: four databases at once, one per CPU of a CI runner.
const replaysAtOnce = 4;

export async function verifyReleases(tools, environment) {
  await historicalRoles(tools, environment);
  const fresh = await definition(tools, environment);
  const starts = upgradeStarts();
  // Main's upgrades were replayed when they merged: a change to neither the database nor its scripts
  // replays the newest alone.
  const paths = ["db", "scripts/database"];
  const changed =
    git("diff", "--name-only", baseCommit(repositoryRoot), "--", ...paths).length +
    git("ls-files", "--others", "--exclude-standard", "--", ...paths).length;
  if (changed === 0) starts.length = Math.min(starts.length, 1);
  const server = { tools, environment, blobs: new Map() };
  const states = starts.map((commit) => ({
    commit,
    names: upgradesAt(commit),
    fixtures: new Set(),
  }));
  const queue = starts.entries();
  const failures = [];
  await Promise.all(
    Array.from({ length: replaysAtOnce }, async () => {
      for (const [index, commit] of queue)
        await verifyFrom(server, commit, states.slice(0, index), fresh).catch((error) => {
          failures[index] = error.message;
        });
    }),
  );
  const found = failures.filter(Boolean);
  assert(found.length === 0, `${found.join("\n")}\n${advice}`);
}
