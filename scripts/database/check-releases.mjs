import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "libpg-query";
import { baseCommit } from "../check-test-budget.mjs";
import { namedUpgrade, schemaStamp } from "./lib.mjs";

const migrations = "db/upgrades";
const anchor = "baseline.sha256";
const naming = `name an upgrade ${migrations}/<UTC time as YYYYMMDDHHMM>-<what-it-does>.sql`;
// Decision (#2129): a name may run ahead by a day, which covers a clock in any time zone. Further
// ahead, every later upgrade would run before it.
const aheadMs = 24 * 60 * 60 * 1000;

async function filesAt(root, directory) {
  const absolute = path.join(root, directory);
  assert((await lstat(absolute)).isDirectory(), `${directory} must be a directory`);
  const entries = await readdir(absolute, { withFileTypes: true });
  for (const entry of entries)
    assert(entry.isFile(), `${directory}/${entry.name} must be a regular file`);
  return entries.map((entry) => entry.name).sort();
}

function writtenAt(name) {
  const [, year, month, day, hour, minute] = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)/u.exec(name);
  const time = `${year}-${month}-${day}T${hour}:${minute}:00.000Z`;
  const at = new Date(time);
  assert(
    !Number.isNaN(at.getTime()) && at.toISOString() === time,
    `${migrations}/${name} names no UTC time; ${naming}`,
  );
  return at.getTime();
}

async function parseUpgrade(name, sql) {
  const { stmts } = await parse(sql.toString());
  assert(stmts.length, `empty upgrade ${migrations}/${name}`);
  assert(
    !stmts.some(({ stmt }) => stmt.TransactionStmt),
    `transaction control in ${migrations}/${name}`,
  );
}

/** Every upgrade on `main` stays as it is, and a change to db/schema brings a new one. */
export async function checkSchemaReleases(root) {
  const base = baseCommit(root);
  assert(base, "missing schema comparison base");
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const files = await filesAt(root, migrations);
  const schema = await filesAt(root, "db/schema");
  assert(schema.length > 0, "no db/schema baseline");
  for (const name of schema) assert(name.endsWith(".sql"), `unexpected db/schema/${name}`);
  const read = (name) => readFile(path.join(root, migrations, name));

  const released = new Set(
    git("ls-tree", "-z", "--name-only", base, "--", migrations + "/").map((name) =>
      path.basename(name),
    ),
  );
  const changed = git(
    "diff",
    "--name-only",
    "--no-renames",
    "--no-ext-diff",
    "-z",
    "--diff-filter=a",
    base,
    "--",
    migrations,
  );
  assert(changed.length === 0, `released schema history changed: ${changed.join(", ")}; ${naming}`);
  assert(files.includes(anchor), "missing baseline.sha256");
  if (!released.has(anchor)) {
    const baseline = await Promise.all(
      schema.map(async (name) => [name, await readFile(path.join(root, "db/schema", name))]),
    );
    assert.equal(
      schemaStamp(baseline),
      `clockgrove baseline sha256:${(await read(anchor)).toString().trim()}`,
      "incorrect starting baseline",
    );
    assert.equal(released.size, 0);
    assert.equal(files.length, 1);
    return;
  }
  const named = files.filter((name) => namedUpgrade.test(name));
  const known = new Set([anchor, ...named]);
  const strays = files.filter((name) => !known.has(name));
  assert(strays.length === 0, `unexpected files in ${migrations}: ${strays.join(", ")}; ${naming}`);
  const added = named.filter((name) => !released.has(name));
  for (const name of named) await parseUpgrade(name, await read(name));
  for (const name of added)
    assert(
      writtenAt(name) <= Date.now() + aheadMs,
      `${migrations}/${name} is named more than a day ahead of now; ${naming}`,
    );
  const reshaped = [
    ...git("diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", base, "--", "db/schema"),
    ...git("ls-files", "--others", "-z", "--", "db/schema"),
  ];
  assert(
    reshaped.length === 0 || added.length > 0,
    `db/schema changed without a new upgrade in ${migrations}; ${naming}`,
  );
}
