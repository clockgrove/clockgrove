// Quality's change checks (issue 725): what a pull request or a main push runs, chosen from the files
// it changes, recording no receipts. Receipts, the evidence manifest and the immutable candidate are
// built only when a release candidate is cut (a dispatched Quality run) and nightly in Qualification,
// both through scripts/bootstrap.mjs. Imports nothing outside Node, so it runs before the install.
// Its test commands run tier 0 only (CLOCKGROVE_TEST_TIER=0, issue 726), infra-validate every tier, and the suites Turborepo
// never caches run only when scripts/ci/affected.mjs says the change can affect them, so a
// docs-only change runs no runtime or database test (docs/runbooks/testing.md, "Test tiers").
// With a known base, test-runtime runs only the tier 0 files Vitest's module graph relates to the
// change (`--changed <base>`: the changed test files and those importing a changed file, issue
// 1142), in its own runtime share beside the package tests' shares (issue 1146); runtime.yml runs every
// tier 0 runtime file on the newest main. On a pull request the runtime and tests shares also run
// the tier 1 files the change itself edits, by name: all of tier 1 runs only in the merge queue, so
// a rewritten tier 1 file would otherwise first run there.
//
//   node scripts/ci/change-checks.mjs scope <base>         prints the scope; writes infrastructure=
//                                                          to GITHUB_OUTPUT when set
//   node scripts/ci/change-checks.mjs run <share> <base>   runs the share's commands
//   node scripts/ci/change-checks.mjs runtime-files <base> lists the runtime files a change selects
//                                                          and the tier 1 and 2 files it edits
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TEST_FILE, tierEntry, tierListDirectory } from "../test-tiers.mjs";
import { affectedPackages, affectedSuites, affectedTests, SUITES } from "./affected.mjs";
import { canonicalCommands } from "./canonical-commands.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// The commands the infrastructure checks run; every repository file they import counts as
// infrastructure, so the list follows the import graph instead of drifting from it. The cloud
// tests run world:deploy as a process, not an import, so it is named here.
export const infrastructureScripts = [
  "scripts/infra-validate.mjs",
  "scripts/infra-plan.mjs",
  "scripts/test-cloud.mjs",
  "scripts/world-deploy.mjs",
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
    // A URL may name a directory (a module's `new URL("../..", import.meta.url)` root): no import.
    if (
      seen.has(file) ||
      !statSync(path.join(directory, file), { throwIfNoEntry: false })?.isFile()
    )
      continue;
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
// A command that names the tier 1 files a change edits (tier1Commands). Naming a file runs it
// whatever its tier; with no tier selected a config also fails, instead of passing, when a name
// matches no file.
const TIER1_COMMAND = "test-tier1-";

/**
 * The jobs package tests run in side by side, by the packages each names; `tests` runs every other
 * one. Each runs one package at a time on CI's 4 CPUs, so the split keeps their times close.
 */
export const TEST_SHARES = {
  tests: undefined,
  "tests-simulator": ["@clockgrove/simulator", "@clockgrove/runtime"],
  "tests-toolchain": ["clockgrove", "create-clockgrove", "@clockgrove/game-target"],
};
const namedPackages = Object.values(TEST_SHARES).flatMap((packages) => packages ?? []);

/** A share's package tests: those in `packages`, or all of the share's when it is undefined. */
export function packageTests(share, packages) {
  const named = TEST_SHARES[share];
  const chosen = packages?.filter((name) => (named ?? namedPackages).includes(name) === !!named);
  const filters = chosen ?? named ?? namedPackages.map((name) => `!${name}`);
  if (filters.length === 0) return [];
  // `--only`: the checks share already runs each package's `check`, which `test` depends on.
  const turbo = ["pnpm", "exec", "turbo", "run", "test", "--only", "--concurrency=25%"];
  return [["test", [...turbo, ...filters.map((name) => `--filter=${name}`)]]];
}

/** The jobs the runtime suite's files are spread over: one took 15 to 19 minutes (2026-12-23). */
export const RUNTIME_SHARES = ["runtime", "runtime-2", "runtime-3"];

/** The environment a share's command runs in: tier 0 unless the command runs every tier. */
export function commandEnvironment(name, environment = process.env) {
  const { CLOCKGROVE_TEST_TIER: tier = "0", ...rest } = environment;
  if (untieredCommands.has(name) || name.startsWith(TIER1_COMMAND)) return rest;
  // The runtime package's own `test` runs the files that need no database, in a tests share.
  const once = name === "test-runtime-changed" ? { CLOCKGROVE_RUNTIME_FILES: "postgres" } : {};
  return { ...rest, ...once, CLOCKGROVE_TEST_TIER: tier || "0" };
}

// Every uncached suite runs when the change is unknown (no usable base).
const everySuite = Object.fromEntries(Object.keys(SUITES).map((suite) => [suite, true]));
export function changeSuites(base, changed) {
  return changed ? affectedSuites(affectedPackages(base), changed) : everySuite;
}

const command = (name) => canonicalCommands.find(([canonical]) => canonical === name);
const runtimeConfig = ["--config", "apps/runtime/vitest.runtime.config.ts"];
/** test:runtime for a change from `base`: its related files, or every file when `base` is unknown. */
export function runtimeCommand(base, shard = []) {
  const [name, argv] = command("test-runtime");
  return base
    ? [`${name}-changed`, [...argv, "--changed", base, ...shard]]
    : [name, [...argv, ...shard]];
}

/** The tier 0 runtime files a change from `base` selects, as `vitest list` names them. */
export function runtimeFiles(base) {
  const result = spawnSync(
    "pnpm",
    ["exec", "vitest", "list", ...runtimeConfig, "--changed", base, "--filesOnly"],
    { cwd: root, encoding: "utf8", env: commandEnvironment("test-runtime-changed") },
  );
  if (result.status !== 0) throw new Error(`vitest list failed:\n${result.stderr}`);
  return result.stdout.split("\n").filter((line) => /\.test\.[cm]?[jt]s$/u.test(line));
}

// The suite test:runtime's config runs (apps/runtime/vitest.runtime.config.ts): test:tier1 runs
// every tier 1 file of apps/runtime through that config, the files test:db names included.
const RUNTIME = "apps/runtime";
// The files infra-validate runs, every tier of them (untieredCommands), when a change touches them.
const INFRA_TESTS = "tests/infra/";

/**
 * The test files above tier 0 that a change edits (deleted files excepted), by their tier entries.
 * `tier1`: the tier 1 files a share runs by name before the merge, by the directory of their tier
 * entries: apps/runtime's through test:runtime, a package's through its own `test` script, as
 * test:tier1 runs them. `unrun`: what no pull request check runs, as `[file, tier]`: every tier 2
 * file (nightly Qualification) and a tier 1 file no package script runs. tests/infra's tier 1
 * file is neither: a change to it runs infra-validate, which runs it.
 */
export function editedTierFiles(changed, directory = root) {
  const edited = { tier1: {}, unrun: [] };
  for (const file of changed ?? []) {
    const absolute = path.join(directory, file);
    if (!TEST_FILE.test(file) || !existsSync(absolute)) continue;
    const tier = tierEntry(absolute)?.tier;
    if (tier === 2) edited.unrun.push([file, tier]);
    if (tier !== 1 || file.startsWith(INFRA_TESTS)) continue;
    const holder = tierListDirectory(absolute, directory);
    const list = path.relative(directory, holder).replaceAll("\\", "/");
    const manifest = path.join(directory, list, "package.json");
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).scripts?.test)
      (edited.tier1[list] ??= []).push(file);
    else edited.unrun.push([file, tier]);
  }
  return edited;
}

/**
 * A share's commands for the tier 1 files a change edits (editedTierFiles): the runtime share
 * names apps/runtime's files to test:runtime, the tests share names each package's files to that
 * package's `test` script. Each file keeps its own tier's per-file budget:
 * scripts/test-file-limit.mjs reads the file's tier, not the run's.
 */
export function tier1Commands(share, tier1) {
  return Object.entries(tier1).flatMap(([list, files]) => {
    if (list === RUNTIME)
      return share === "runtime"
        ? [[`${TIER1_COMMAND}runtime`, ["pnpm", "run", "test:runtime", ...files]]]
        : [];
    const named = files.map((file) => file.slice(list.length + 1));
    return share === "tests"
      ? [[`${TIER1_COMMAND}${list}`, ["pnpm", "--filter", `./${list}`, "run", "test", ...named]]]
      : [];
  });
}

/** The Qualification job that runs a tier 2 file, for a dispatch of that one job (`only`). */
const qualificationJob = (file) =>
  /\.long-run\.test\./u.test(file) ? "long-run" : "qualification-commands";

/** What to tell the author about the edited files no pull request check runs; "" for none. */
export function unrunNotice(unrun) {
  if (unrun.length === 0) return "";
  const lines = unrun.map(([file, tier]) =>
    tier === 2
      ? `- \`${file}\` (tier 2): nightly Qualification, job \`${qualificationJob(file)}\``
      : `- \`${file}\` (tier 1): in the merge queue, in tier 1`,
  );
  const dispatch = unrun.some(([, tier]) => tier === 2)
    ? "\n\nTo run a tier 2 file on this branch before the merge, dispatch Qualification with `only` set to its job: `gh workflow run qualification.yml --ref <branch> -f only=<job>`."
    : "";
  return `### Edited test files no pull request check runs\n\n${lines.join("\n")}${dispatch}\n`;
}

/** `tier1`: the tier 1 files the change edits (editedTierFiles); none but on a pull request. */
export function shareCommands(
  share,
  scope,
  suites = everySuite,
  base = undefined,
  tier1 = {},
  packages = undefined,
  runtimeFileCount = Number.POSITIVE_INFINITY,
) {
  const runtimeShare = RUNTIME_SHARES.indexOf(share);
  // Vitest refuses more shards than files, so the first share runs a handful of files alone.
  const split = runtimeFileCount >= RUNTIME_SHARES.length;
  const shard = split ? [`--shard=${runtimeShare + 1}/${RUNTIME_SHARES.length}`] : [];
  const commands = {
    checks: [
      command("check"),
      command("verify-docs"),
      ...(scope.supplyChain ? [command("supply-chain")] : []),
      ...(scope.infrastructure
        ? [
            command("infra-validate"),
            ["infra-plan", ["pnpm", "run", "infra:plan", "ci"]],
            // The fixture world's cloud check runs beside the zero-resource plan (issue 402).
            ["test-cloud", ["pnpm", "run", "test:cloud", "ci", "--world", "worlds/fixture"]],
          ]
        : []),
    ],
    ...Object.fromEntries(
      Object.keys(TEST_SHARES).map((name) => [
        name,
        [...packageTests(name, packages), ...tier1Commands(name, tier1)],
      ]),
    ),
    ...Object.fromEntries(
      RUNTIME_SHARES.map((name, index) => [
        name,
        [
          ...(suites.runtime && (split || index === 0) ? [runtimeCommand(base, shard)] : []),
          ...(index === 0 ? tier1Commands(name, tier1) : []),
        ],
      ]),
    ),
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
  const edited = editedTierFiles(changed);
  if (mode === "runtime-files") {
    const files = runtimeFiles(base);
    console.log(`${files.length} tier 0 runtime files related to the change`);
    for (const file of files) console.log(`  ${file}`);
    const tier1 = edited.tier1[RUNTIME] ?? [];
    console.log(`${tier1.length} tier 1 runtime files the change edits`);
    for (const file of tier1) console.log(`  ${file}`);
    process.stdout.write(unrunNotice(edited.unrun));
  } else if (mode === "scope") {
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `infrastructure=${scope.infrastructure}\n`);
  } else if (mode === "run") {
    const share = rest[0];
    const suites = share === "checks" ? everySuite : changeSuites(base, changed);
    // The merge queue runs every tier 1 file in its own job, so only a pull request (or a run by
    // hand) names the edited ones.
    const namesEdited = !["merge_group", "push"].includes(process.env.GITHUB_EVENT_NAME);
    const related =
      changed && suites.runtime && RUNTIME_SHARES.includes(share) ? runtimeFiles(base) : undefined;
    const commands = shareCommands(
      share,
      scope,
      suites,
      changed && base,
      namesEdited ? edited.tier1 : {},
      changed && share in TEST_SHARES ? affectedTests(affectedPackages(base), changed) : undefined,
      related?.length,
    );
    const tier = process.env.CLOCKGROVE_TEST_TIER || "0";
    console.log(
      `tier ${tier}; ${commands.map(([name]) => name).join(", ") || "nothing this change can affect"}`,
    );
    if (related) {
      console.log(
        `test-runtime runs ${related.length} files related to the change against ${base}, over ${RUNTIME_SHARES.join(", ")}:`,
      );
      for (const file of related) console.log(`  ${file}`);
    }
    for (const [name, argv] of commands.filter(([name]) => name.startsWith(TIER1_COMMAND))) {
      const files = argv.filter((argument) => TEST_FILE.test(argument));
      console.log(`${name} runs ${files.length} tier 1 files the change edits:`);
      for (const file of files) console.log(`  ${file}`);
    }
    if (share === "runtime" && namesEdited && edited.unrun.length) {
      const notice = unrunNotice(edited.unrun);
      process.stdout.write(notice);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, notice);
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
