import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "libpg-query";
import { baseCommit } from "../check-test-budget.mjs";

const registry = "db/migrations/releases.json";
const digest = /^[0-9a-f]{64}$/u;

async function filesAt(directory) {
  assert((await lstat(directory)).isDirectory(), `${directory} must be a directory`);
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries)
    assert(entry.isFile(), `${directory}/${entry.name} must be a regular file`);
  return entries.map((entry) => entry.name).sort();
}

// The deploy stamp hashes sorted file names, a NUL and the unmodified SQL bytes.
async function baseline(names, read) {
  const hash = createHash("sha256");
  assert(names.length > 0, "no db/schema baseline");
  for (const name of names) {
    assert(name.endsWith(".sql"), `unexpected db/schema/${name}`);
    hash.update(`${name}\0`).update(await read(name));
  }
  return hash.digest("hex");
}

async function released(root) {
  const base = baseCommit(root);
  assert(base, "missing schema comparison base");
  const git = (...args) => execFileSync("git", args, { cwd: root });
  if (git("ls-tree", base, "--", registry).length)
    return JSON.parse(git("show", `${base}:${registry}`).toString());

  // On adoption only, anchor release zero to the baseline already shipped.
  const names = git("ls-tree", "-z", "--name-only", `${base}:db/schema`)
    .toString()
    .split("\0")
    .filter(Boolean)
    .sort();
  const initial = await baseline(names, (name) => git("show", `${base}:db/schema/${name}`));
  return [{ baseline: initial, upgrade: null }];
}

export async function checkSchemaReleases(root) {
  const migrations = path.join(root, "db/migrations");
  const schema = path.join(root, "db/schema");
  const files = await filesAt(migrations);
  assert(files.includes("releases.json"), `missing ${registry}`);
  const releases = JSON.parse(await readFile(path.join(root, registry), "utf8"));
  assert(Array.isArray(releases) && releases.length > 0, `${registry} must list schema releases`);
  const history = await released(root);
  assert.deepEqual(releases.slice(0, history.length), history, "released schema history changed");

  const seen = new Set();
  const expected = ["releases.json"];
  for (const [index, release] of releases.entries()) {
    assert.deepEqual(
      Object.keys(release).sort(),
      ["baseline", "upgrade"],
      `${registry} entry ${index}`,
    );
    assert(
      typeof release.baseline === "string" && digest.test(release.baseline),
      `invalid baseline at release ${index}`,
    );
    assert(!seen.has(release.baseline), `duplicate baseline at release ${index}`);
    seen.add(release.baseline);
    if (index === 0) {
      assert.equal(release.upgrade, null, "release zero has no upgrade");
      continue;
    }
    const file = `${index}.sql`;
    expected.push(file);
    const sql = await readFile(path.join(migrations, file));
    const { stmts } = await parse(sql.toString());
    assert(stmts.length, `empty upgrade db/migrations/${file}`);
    assert(
      !stmts.some(({ stmt }) => stmt.TransactionStmt),
      `transaction control in db/migrations/${file}`,
    );
    assert.equal(
      release.upgrade,
      createHash("sha256").update(sql).digest("hex"),
      `db/migrations/${file} checksum changed`,
    );
  }
  assert.deepEqual(files, expected.sort(), "unexpected files in db/migrations");
  const current = await baseline(await filesAt(schema), (name) =>
    readFile(path.join(schema, name)),
  );
  assert.equal(
    releases.at(-1).baseline,
    current,
    `db/schema changed without a matching upgrade in ${registry}`,
  );
}
