#!/usr/bin/env node
// Affected-only tier 0 (docs/runbooks/testing.md, "Test tiers"). Turborepo already replays `check`
// and `test` per package; the suites it never caches run on a pull request only when the change can
// affect what they read: a package they read, as `turbo ls --affected` decides between the base and
// head commits, or a path outside the package tree that package tests read (the `$TURBO_ROOT$`
// inputs of turbo.json's `test` task, issue 1141). A global input (turbo.json globalDependencies)
// affects every package; a change no task reads (a workflow, an agent skill, a wave plan), none.
// Usage: node scripts/ci/affected.mjs <base> [<head>]; prints `<suite>=true|false` per suite.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Each uncached suite and the packages whose files it reads. */
export const SUITES = {
  // pnpm test:runtime: the runtime's files on the testkit's shared server and runtime.
  runtime: ["@clockgrove/runtime", "@clockgrove/testkit"],
  // pnpm test:db and db:verify: the runtime's database files, persistence and the shared server.
  database: ["@clockgrove/persistence", "@clockgrove/runtime", "@clockgrove/testkit"],
  // pnpm test:replay: tests/replay imports application and contracts.
  replay: ["@clockgrove/application", "@clockgrove/contracts"],
};

/** The workspace packages a change from `base` to `head` affects, by Turborepo. */
export function affectedPackages(base, head = "HEAD") {
  const output = execFileSync(
    path.join(root, "node_modules/.bin/turbo"),
    ["ls", "--affected", "--output=json"],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, TURBO_SCM_BASE: base, TURBO_SCM_HEAD: head },
    },
  );
  return JSON.parse(output).packages.items.map((item) => item.name);
}

/** The files a change from `base` to `head` touches. */
export function changedFiles(base, head = "HEAD") {
  return execFileSync("git", ["diff", "--name-only", "--no-renames", base, head], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter(Boolean);
}

/** The globs, relative to the checkout, of the paths outside the package tree package tests read. */
export function testRootInputs(turbo = JSON.parse(readFileSync(path.join(root, "turbo.json")))) {
  return (turbo.tasks.test.inputs ?? [])
    .filter((glob) => glob.replace(/^!/u, "").startsWith("$TURBO_ROOT$/"))
    .map((glob) => glob.replace("$TURBO_ROOT$/", ""));
}

/** Whether `file` matches the globs: one that is not negated, and no negated one. */
const matches = (file, globs) =>
  globs.some((glob) => !glob.startsWith("!") && path.posix.matchesGlob(file, glob)) &&
  !globs.some((glob) => glob.startsWith("!") && path.posix.matchesGlob(file, glob.slice(1)));

/** Whether each suite runs, given the affected packages and the changed files. */
export function affectedSuites(packages, changed = [], rootInputs = testRootInputs()) {
  const readByTests = changed.some((file) => matches(file, rootInputs));
  return Object.fromEntries(
    Object.entries(SUITES).map(([suite, readers]) => [
      suite,
      readByTests || readers.some((reader) => packages.includes(reader)),
    ]),
  );
}

/** The names of the workspace packages with a `test` script. */
export function testPackages(directory = root) {
  return ["packages", "apps", "templates"].flatMap((parent) =>
    readdirSync(path.join(directory, parent)).flatMap((name) => {
      const manifest = path.join(directory, parent, name, "package.json");
      if (!existsSync(manifest)) return [];
      const { name: packageName, scripts } = JSON.parse(readFileSync(manifest, "utf8"));
      return scripts?.test ? [packageName] : [];
    }),
  );
}

/**
 * The packages whose `test` a change can affect: those Turborepo names, those whose tasks turbo.json
 * says read an affected package or a changed root path, and the ones Turborepo never caches (their
 * tests read the whole checkout). A root path every package's tests read affects them all.
 */
export function affectedTests(
  packages,
  changed,
  all = testPackages(),
  turbo = JSON.parse(readFileSync(path.join(root, "turbo.json"), "utf8")),
) {
  if (changed.some((file) => matches(file, testRootInputs(turbo)))) return all;
  return all.filter((name) =>
    [`${name}#check`, `${name}#test`].some((id) => {
      const task = turbo.tasks[id] ?? {};
      const inputs = testRootInputs({ tasks: { test: task } });
      return (
        packages.includes(name) ||
        (id.endsWith("#test") && task.cache === false) ||
        (task.dependsOn ?? []).some((on) => packages.includes(on.split("#transit")[0])) ||
        changed.some((file) => matches(file, inputs))
      );
    }),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [base, head = "HEAD"] = process.argv.slice(2);
  if (!base) throw new Error("usage: node scripts/ci/affected.mjs <base> [<head>]");
  const packages = affectedPackages(base, head);
  console.log(`packages=${packages.join(",")}`);
  for (const [suite, runs] of Object.entries(affectedSuites(packages, changedFiles(base, head))))
    console.log(`${suite}=${runs}`);
}
