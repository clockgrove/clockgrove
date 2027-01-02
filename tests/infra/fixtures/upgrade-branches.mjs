// Branches and merges that each change the database, in a repository of their own.
import { execFile, execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll } from "vitest";
import { repositoryRoot } from "../../../scripts/database/lib.mjs";

export const run = promisify(execFile);
let directory;
/** The first commit of `main`. */
export let main;
let checkouts = 0;
// Read once: a minute that turned between two branches would change the order of their upgrades.
const started = Date.now();

// A repository of its own: this checkout's database and scripts as its first commit on main.
const git = (cwd, ...args) =>
  execFileSync(
    "git",
    [
      ...["user.name=upgrade", "user.email=test@example.invalid", "commit.gpgsign=false"],
      "core.hooksPath=/dev/null",
      // Media stay the bytes this checkout holds, pointers or files.
      ...["process=", "clean=cat", "smudge=cat", "required=false"].map((s) => `filter.lfs.${s}`),
    ]
      .flatMap((setting) => ["-c", setting])
      .concat(args),
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
/** This process's environment without what names its own repository, base or shared database. */
export const environment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !key.startsWith("GIT_") &&
      !/^(CONTRACT_BASE_COMMIT|PENDULUM_BASE_SHA|CLOCKGROVE_TEST_DATABASE_SERVER)$/u.test(key),
  ),
);

/** Gives the calling test file its repository, of these paths of this checkout. */
export function useRepository(
  entries = [
    "db",
    "scripts",
    "tests/database",
    "package.json",
    "packages/testkit/src/database-distance.ts",
    "packages/testkit/src/round-trips.ts",
  ],
) {
  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "named-upgrades-"));
    const root = path.join(directory, "main");
    for (const entry of entries)
      await cp(path.join(repositoryRoot, entry), path.join(root, entry), {
        recursive: true,
        verbatimSymlinks: true,
      });
    git(root, "init", "--quiet", "--initial-branch=main");
    git(root, "add", "--all");
    git(root, "commit", "--quiet", "-m", "main");
    main = git(root, "rev-parse", "HEAD");
  });
  afterAll(() => rm(directory, { recursive: true, force: true }));
}

export async function checkout(commit, linked = true) {
  const root = path.join(directory, `checkout-${++checkouts}`);
  git(path.join(directory, "main"), "worktree", "add", "--quiet", "--detach", root, commit);
  if (linked)
    await symlink(path.join(repositoryRoot, "node_modules"), path.join(root, "node_modules"));
  return root;
}

/**
 * The commit of a branch off `from` whose pull request changes one schema file and adds one upgrade,
 * named `minutes` after this file started.
 */
export async function branch(from, minutes, slug, file, change, sql) {
  const root = await checkout(from);
  const schema = path.join(root, "db/schema", file);
  await writeFile(schema, change(await readFile(schema, "utf8")));
  const time = new Date(started + minutes * 60_000).toISOString().slice(0, 16);
  await writeFile(path.join(root, "db/upgrades", `${time.replace(/\D/gu, "")}-${slug}.sql`), sql);
  git(root, "add", "db");
  git(root, "commit", "--quiet", "-m", slug);
  return git(root, "rev-parse", "HEAD");
}

/** Merges the branch into `onto` as main does; a conflict throws. */
export async function merge(onto, commit) {
  const root = await checkout(onto);
  git(root, "merge", "--quiet", "--no-ff", "-m", "merge", commit);
  return git(root, "rev-parse", "HEAD");
}

/** On a pull request's merge into `base`: the release check `pnpm run check` makes, then db:verify. */
export async function verify(base, merged) {
  const cwd = await checkout(merged);
  const env = { ...environment, CONTRACT_BASE_COMMIT: base };
  const check =
    'await (await import("./scripts/database/check-releases.mjs")).checkSchemaReleases(process.cwd())';
  await run(process.execPath, ["--input-type=module", "-e", check], { cwd, env });
  // What `pnpm run db:verify` runs, without pnpm's own check of the linked node_modules.
  return run(process.execPath, ["scripts/database/verify.mjs"], {
    cwd,
    env,
    maxBuffer: 64 * 1024 * 1024,
  }).then(
    ({ stdout }) => ({ passed: true, output: stdout }),
    ({ stdout, stderr }) => ({ passed: false, output: stdout + stderr }),
  );
}

/** The content of a commit, whatever its history. */
export const treeOf = (commit) =>
  git(path.join(directory, "main"), "rev-parse", `${commit}^{tree}`);
