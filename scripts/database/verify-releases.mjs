import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { baseCommit } from "../check-test-budget.mjs";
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

export function isShallowCheckout() {
  return git("rev-parse", "--is-shallow-repository").toString().trim() === "true";
}

function findReleaseTree(base, version) {
  // Only first-parent history of the accepted base represents shipped releases.
  const commits = git("log", "--first-parent", "--format=%H", base, "--", registry)
    .toString()
    .trim()
    .split("\n");
  for (const commit of new Set([base, ...commits])) {
    if (!commit || !git("ls-tree", commit, "--", registry).length) continue;
    const history = JSON.parse(git("show", `${commit}:${registry}`).toString());
    if (history.length <= version + 1) {
      const baseline = releases[history.length - 1].baseline;
      assert.equal(history.at(-1).baseline, baseline, "released baseline changed");
      return { tree: `${commit}:db/schema`, baseline };
    }
  }
  return undefined;
}

// A pull request's checks share checks out only its merge commit's parents (quality.yml), so an
// older release's commit is missing there: deepen the base's history from origin, without
// credentials as hosted-qualification.mjs fetches, until it is present. The digest check in
// installReleasedSchema still covers every byte of the release.
function releaseTree(version) {
  const base = baseCommit(repositoryRoot);
  assert(base, "missing schema comparison base");
  for (let depth = 64; ; depth *= 2) {
    const found = findReleaseTree(base, version);
    if (found) return found;
    if (!isShallowCheckout() || depth > 8192)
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
