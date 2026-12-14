// Quality's change checks (issue 725): what a pull request or a main push runs, chosen from the files
// it changes, recording no receipts. Receipts, the evidence manifest and the immutable candidate are
// built only when a release candidate is cut (a dispatched Quality run) and nightly in Qualification,
// both through scripts/bootstrap.mjs. Imports nothing outside Node, so it runs before the install.
// Its test commands run tier 0 only (CLOCKGROVE_TEST_TIER=0, issue 726), infra-validate every tier, and the suites Turborepo
// never caches run only when scripts/ci/affected.mjs says the change can affect them, so a
// docs-only change runs no runtime or database test (docs/runbooks/testing.md, "Test tiers").
// With a known base, test-runtime runs only the tier 0 files Vitest's module graph relates to the
// change (`--changed <base>`: the changed test files and those importing a changed file, issue
// 1142), in its own runtime share beside the tests share (issue 1146); runtime.yml runs every tier
// 0 runtime file after each merge to main.
//
//   node scripts/ci/change-checks.mjs scope <base>         prints the scope; writes infrastructure=
//                                                          to GITHUB_OUTPUT when set
//   node scripts/ci/change-checks.mjs run <share> <base>   runs the share's commands
//   node scripts/ci/change-checks.mjs runtime-files <base> lists the runtime files a change selects
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { affectedPackages, affectedSuites, SUITES } from "./affected.mjs";
import { canonicalCommands } from "./canonical-commands.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// The commands the infrastructure checks run; every repository file they import counts as
// infrastructure, so the list follows the import graph instead of drifting from it.
export const infrastructureScripts = [
  "scripts/infra-validate.mjs",
  "scripts/infra-plan.mjs",
  "scripts/test-cloud.mjs",
];
const infrastructurePaths =
  /^(?:infra|tests\/infra|tests\/cloud|worlds\/[^/]+\/deploy)\/|^\.github\/workflows\/(?:deploy|release)\.yml$|^scripts\/ci\/toolchain\.sh$/u;
// The full supply-chain check reads the lockfile and the registry: it runs when either it or the
// checker itself changes. `pnpm check` already runs its working-tree checks on every change.
const dependencyPaths = /^pnpm-lock\.yaml$|^scripts\/supply-chain\.mjs$/u;
const relativeImport =
  /(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']|new URL\(\s*["'](\.{1,2}\/[^"']+)["']/gu;

export function importClosure(directory, entries) {
  const seen = new Set();
  const pending = [...entries];
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file) || !existsSync(path.join(directory, file))) continue;
    seen.add(file);
    for (const [, specifier, url] of readFileSync(path.join(directory, file), "utf8").matchAll(
      relativeImport,
    ))
      pending.push(
        path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier ?? url)),
      );
  }
  return seen;
}

// `changed` undefined (no usable base, such as a new branch) runs everything.
export function changeScope(changed, directory = root) {
  if (!changed) return { supplyChain: true, infrastructure: true };
  const closure = importClosure(directory, infrastructureScripts);
  return {
    supplyChain: changed.some((file) => dependencyPaths.test(file)),
    infrastructure: changed.some((file) => infrastructurePaths.test(file) || closure.has(file)),
  };
}

// Commands that run every tier of their files: infra-validate runs only when a change touches the
// infrastructure, and then its own tier 1 test (tests/infra/configuration.test.ts) is the file such a
// change most affects, so the pull request runs it before merge rather than after.
export const untieredCommands = new Set(["infra-validate"]);

/** The environment a share's command runs in: tier 0 unless the command runs every tier. */
export function commandEnvironment(name, environment = process.env) {
  const { CLOCKGROVE_TEST_TIER: tier = "0", ...rest } = environment;
  return untieredCommands.has(name) ? rest : { ...rest, CLOCKGROVE_TEST_TIER: tier || "0" };
}

// Every uncached suite runs when the change is unknown (no usable base).
const everySuite = Object.fromEntries(Object.keys(SUITES).map((suite) => [suite, true]));
export function changeSuites(base, changed) {
  return changed ? affectedSuites(affectedPackages(base), changed) : everySuite;
}

const command = (name) => canonicalCommands.find(([canonical]) => canonical === name);
const runtimeConfig = ["--config", "apps/runtime/vitest.runtime.config.ts"];
/** test:runtime for a change from `base`: its related files, or every file when `base` is unknown. */
export function runtimeCommand(base) {
  return base
    ? ["test-runtime", ["pnpm", "run", "test:runtime", "--changed", base]]
    : command("test-runtime");
}

/** The tier 0 runtime files a change from `base` selects, as `vitest list` names them. */
export function runtimeFiles(base) {
  const result = spawnSync(
    "pnpm",
    ["exec", "vitest", "list", ...runtimeConfig, "--changed", base, "--filesOnly"],
    { cwd: root, encoding: "utf8", env: commandEnvironment("test-runtime") },
  );
  if (result.status !== 0) throw new Error(`vitest list failed:\n${result.stderr}`);
  return result.stdout.split("\n").filter((line) => /\.test\.[cm]?[jt]s$/u.test(line));
}

export function shareCommands(share, scope, suites = everySuite, base = undefined) {
  const commands = {
    checks: [
      command("check"),
      command("verify-docs"),
      ...(scope.supplyChain ? [command("supply-chain")] : []),
      ...(scope.infrastructure
        ? [
            command("infra-validate"),
            ["infra-plan", ["pnpm", "run", "infra:plan", "ci"]],
            ["test-cloud", ["pnpm", "run", "test:cloud", "ci"]],
          ]
        : []),
    ],
    tests: [command("test")],
    runtime: suites.runtime ? [runtimeCommand(base)] : [],
    database: [
      ...(suites.database ? [command("test-db")] : []),
      ...(suites.replay ? [command("test-replay")] : []),
      ...(suites.database ? [command("db-verify")] : []),
    ],
  }[share];
  if (!commands) throw new Error(`unknown share: ${share}`);
  return commands;
}

export function changedFiles(base, directory = root) {
  if (!/^[0-9a-f]{40}$/u.test(base ?? "") || /^0+$/u.test(base)) return undefined;
  const result = spawnSync("git", ["diff", "--name-only", "--no-renames", base, "HEAD"], {
    cwd: directory,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout.split("\n").filter(Boolean) : undefined;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  const base = rest.at(-1);
  const changed = changedFiles(base);
  const scope = changeScope(changed);
  console.log(
    `change scope against ${base || "no base"}: supply chain ${scope.supplyChain ? "full" : "skipped"}, infrastructure ${scope.infrastructure ? "runs" : "skipped"}`,
  );
  if (mode === "runtime-files") {
    const files = runtimeFiles(base);
    console.log(`${files.length} tier 0 runtime files related to the change`);
    for (const file of files) console.log(`  ${file}`);
  } else if (mode === "scope") {
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `infrastructure=${scope.infrastructure}\n`);
  } else if (mode === "run") {
    const share = rest[0];
    const suites = share === "checks" ? everySuite : changeSuites(base, changed);
    const commands = shareCommands(share, scope, suites, changed && base);
    const tier = process.env.CLOCKGROVE_TEST_TIER || "0";
    console.log(
      `tier ${tier}; ${commands.map(([name]) => name).join(", ") || "nothing this change can affect"}`,
    );
    if (changed && suites.runtime && share === "runtime") {
      const files = runtimeFiles(base);
      console.log(`test-runtime runs ${files.length} files related to the change against ${base}:`);
      for (const file of files) console.log(`  ${file}`);
    }
    const failed = [];
    for (const [name, argv] of commands) {
      const started = performance.now();
      const result = spawnSync(argv[0], argv.slice(1), {
        cwd: root,
        stdio: "inherit",
        env: commandEnvironment(name),
      });
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      console.log(`${name}: ${result.status === 0 ? "passed" : "failed"} in ${seconds} s`);
      if (result.status !== 0) failed.push(name);
    }
    if (failed.length) {
      console.error(`failed: ${failed.join(", ")}`);
      process.exitCode = 1;
    }
  } else
    throw new Error(
      "usage: change-checks.mjs scope <base> | run <share> <base> | runtime-files <base>",
    );
}
