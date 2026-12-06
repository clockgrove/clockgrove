#!/usr/bin/env node
// Affected-only tier 0 (docs/runbooks/testing.md, "Test tiers"). Turborepo already replays `check`
// and `test` per package; the suites it never caches run on a pull request only when the change can
// affect a package they read, as `turbo ls --affected` decides between the base and head commits.
// A global input (turbo.json globalDependencies) affects every package; a docs-only change, none.
// Usage: node scripts/ci/affected.mjs <base> [<head>]; prints `<suite>=true|false` per suite.
import { execFileSync } from "node:child_process";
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

/** Whether each suite runs, given the affected packages. */
export function affectedSuites(packages) {
  return Object.fromEntries(
    Object.entries(SUITES).map(([suite, readers]) => [
      suite,
      readers.some((reader) => packages.includes(reader)),
    ]),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [base, head = "HEAD"] = process.argv.slice(2);
  if (!base) throw new Error("usage: node scripts/ci/affected.mjs <base> [<head>]");
  for (const [suite, runs] of Object.entries(affectedSuites(affectedPackages(base, head))))
    console.log(`${suite}=${runs}`);
}
