// Quality's change checks (issue 725): what a pull request or a main push runs, chosen from the files
// it changes, recording no receipts. Receipts, the evidence manifest and the immutable candidate are
// built only when a release candidate is cut (a dispatched Quality run) and nightly in Qualification,
// both through scripts/bootstrap.mjs. Imports nothing outside Node, so it runs before the install.
// PRs and merge groups run affected tier 0 packages, edited runtime database files and
// edited tier 1 files by name. runtime.yml covers all tier 0 runtime files on main.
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
import {
  readTierList,
  shareOfFiles,
  TEST_FILE,
  tierEntry,
  tierListDirectories,
  tierListDirectory,
} from "../test-tiers.mjs";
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
    databaseTests: changed.some(
      (file) => file.startsWith("tests/database/") || file === "scripts/database/test.mjs",
    ),
    supplyChain: changed.some((file) => dependencyPaths.test(file)),
    infrastructure: changed.some((file) => infrastructurePaths.test(file) || closure.has(file)),
  };
}

// A command that names the tier 1 files a change edits (tier1Commands). Naming a file runs it
// whatever its tier; with no tier selected a config also fails, instead of passing, when a name
// matches no file.
const TIER1_COMMAND = "test-tier1-";

// Keep the package as Turbo's cache unit. Include testkit's root suites in its weight.
export const TEST_SHARES = ["tests", "tests-simulator", "tests-toolchain"];
// Uncached Vitest wall seconds on four CPUs (#3170, 2026-12-29). Transform,
// import and global setup dominate several suites. Use file estimates for
// packages without a measurement until the next rebalance.
const unitSeconds = new Map([
  ["@clockgrove/application", 65.81],
  ["@clockgrove/client", 6.33],
  ["@clockgrove/contracts", 4.87],
  ["@clockgrove/domain", 3.54],
  ["@clockgrove/kernel", 91.32],
  ["@clockgrove/media-desk", 15.38],
  ["@clockgrove/media-factory", 2.64],
  ["@clockgrove/model-gateway", 2.86],
  ["@clockgrove/persistence", 9.13],
  ["@clockgrove/runtime", 66.85],
  ["@clockgrove/simulator", 108.43],
  ["@clockgrove/testkit", 96.51],
  ["@clockgrove/world-pack-sdk", 17.08],
]);

export function unitPackages() {
  const packages = [];
  const units = (directory) =>
    Object.entries(readTierList(directory)).filter(([, entry]) => entry.tier === 0);
  for (const directory of tierListDirectories()) {
    if (directory === path.join(root, "tests")) continue;
    const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
    if (!manifest.scripts?.test) continue;
    const files = units(directory);
    if (manifest.name === "@clockgrove/testkit")
      files.push(
        ...units(path.join(root, "tests")).filter(([file]) => /^(ci|infra|soak)\//u.test(file)),
      );
    if (files.length)
      packages.push({
        name: manifest.name,
        seconds:
          unitSeconds.get(manifest.name) ??
          files.reduce((sum, [, entry]) => sum + entry.seconds, 0),
      });
  }
  return packages;
}

export function packageTests(share, packages) {
  const files = unitPackages().filter((file) => !packages || packages.includes(file.name));
  const chosen = shareOfFiles(files, {
    index: TEST_SHARES.indexOf(share) + 1,
    count: TEST_SHARES.length,
  });
  if (!chosen.length) return [];
  const turbo = ["pnpm", "exec", "turbo", "run", "test", "--only", "--concurrency=25%"];
  return [["test", [...turbo, ...chosen.map(({ name }) => `--filter=${name}`)]]];
}

/** The jobs the runtime suite's files are spread over: one took 15 to 19 minutes (2026-12-23). */
export const RUNTIME_SHARES = ["runtime", "runtime-2", "runtime-3"];

/** The environment a share's command runs in: tier 0 unless the command runs every tier. */
export function commandEnvironment(name, environment = process.env) {
  const { CLOCKGROVE_TEST_TIER: _tier, ...rest } = environment;
  if (name.startsWith(TIER1_COMMAND)) return rest;
  return { ...rest, CLOCKGROVE_TEST_TIER: "0" };
}

// Every uncached suite runs when the change is unknown (no usable base).
const everySuite = Object.fromEntries(Object.keys(SUITES).map((suite) => [suite, true]));
export function changeSuites(base, changed) {
  return changed ? affectedSuites(affectedPackages(base), changed) : everySuite;
}

const command = (name) => canonicalCommands.find(([canonical]) => canonical === name);
export function runtimeCommand(files, shard = []) {
  const [name, argv] = command("test-runtime");
  return files ? [name + "-edited", [...argv, ...files]] : [name, [...argv, ...shard]];
}

// Non-Postgres contracts run in the runtime package's test share.
export function runtimeFiles(changed, directory = root) {
  return changed?.filter(
    (file) =>
      file.startsWith("apps/runtime/test/") &&
      file.endsWith(".postgres.test.ts") &&
      existsSync(path.join(directory, file)) &&
      tierEntry(path.join(directory, file))?.tier === 0,
  );
}

// The suite test:runtime's config runs (apps/runtime/vitest.runtime.config.ts): test:tier1 uses
// that config for PostgreSQL files, including those named by test:db.
const RUNTIME = "apps/runtime";
/**
 * The test files above tier 0 that a change edits (deleted files excepted), by their tier entries.
 * `tier1`: the tier 1 files a share runs by name before the merge, by the directory of their tier
 * entries: PostgreSQL through test:runtime, a package's through its own `test` script, as
 * test:tier1 runs them. `unrun`: what no pull request check runs, as `[file, tier]`: every tier 2
 * file (nightly Qualification) and a tier 1 file no package script runs. Root tests run through testkit.
 */
export function editedTierFiles(changed, directory = root) {
  const edited = { tier1: {}, unrun: [] };
  for (const file of changed ?? []) {
    const absolute = path.join(directory, file);
    if (!TEST_FILE.test(file) || !existsSync(absolute)) continue;
    const tier = tierEntry(absolute)?.tier;
    if (tier === 2) edited.unrun.push([file, tier]);
    if (tier !== 1) continue;
    const holder = tierListDirectory(absolute, directory);
    const list = path.relative(directory, holder).replaceAll("\\", "/");
    const manifest = path.join(directory, list, "package.json");
    if (
      list === "tests" ||
      (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).scripts?.test)
    )
      (edited.tier1[list] ??= []).push(file);
    else edited.unrun.push([file, tier]);
  }
  return edited;
}

/**
 * A share's commands for the tier 1 files a change edits (editedTierFiles): the runtime share
 * names PostgreSQL files to test:runtime, tests-toolchain names each package's files to that
 * package's `test` script. Each file keeps its own tier's per-file budget:
 * scripts/test-file-limit.mjs reads the file's tier, not the run's.
 */
export function tier1Commands(share, tier1) {
  const commands = [];
  const add = (name, argv) => commands.push([TIER1_COMMAND + name, ["pnpm", ...argv]]);
  for (const [list, files] of Object.entries(tier1)) {
    if (list === RUNTIME && RUNTIME_SHARES.includes(share)) {
      const selected = files
        .filter((file) => file.endsWith(".postgres.test.ts"))
        .filter((_, i) => i % RUNTIME_SHARES.length === RUNTIME_SHARES.indexOf(share));
      if (selected.length) add("runtime", ["run", "test:runtime", ...selected]);
    }
    if (share !== "tests-toolchain") continue;
    if (list === "tests") {
      const cloud = files.filter((file) => file.startsWith("tests/cloud/"));
      if (cloud.length)
        add("cloud", ["run", "test:cloud", "ci", "--world", "worlds/fixture", "--", ...cloud]);
      const replay = files.filter((file) => file.startsWith("tests/replay/"));
      if (replay.length) add("replay", ["exec", "vitest", "run", ...replay]);
      const rootFiles = files.filter((file) => !cloud.includes(file) && !replay.includes(file));
      if (rootFiles.length)
        add(list, ["--filter", "./packages/testkit", "run", "test", ...rootFiles]);
      continue;
    }
    const named = files
      .filter((file) => list !== RUNTIME || !file.endsWith(".postgres.test.ts"))
      .map((file) => file.slice(list.length + 1));
    if (named.length) add(list, ["--filter", "./" + list, "run", "test", ...named]);
  }
  return commands;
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
      : `- \`${file}\` (tier 1): nightly Qualification, job \`tier1\``,
  );
  const dispatch = unrun.some(([, tier]) => tier === 2)
    ? "\n\nTo run a tier 2 file on this branch before the merge, dispatch Qualification with `only` set to its job: `gh workflow run qualification.yml --ref <branch> -f only=<job>`."
    : "";
  return `### Edited test files no pull request check runs\n\n${lines.join("\n")}${dispatch}\n`;
}

/** `tier1`: the tier 1 files the change edits (editedTierFiles); on PRs and merge groups. */
export function shareCommands(
  share,
  scope,
  suites = everySuite,
  files = undefined,
  tier1 = {},
  packages = undefined,
) {
  const runtimeShare = RUNTIME_SHARES.indexOf(share);
  const shard = [`--shard=${runtimeShare + 1}/${RUNTIME_SHARES.length}`];
  const selected = files?.filter((_, index) => index % RUNTIME_SHARES.length === runtimeShare);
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
      TEST_SHARES.map((name) => [
        name,
        [...packageTests(name, packages), ...tier1Commands(name, tier1)],
      ]),
    ),
    ...Object.fromEntries(
      RUNTIME_SHARES.map((name) => [
        name,
        [
          ...((selected ? selected.length : suites.runtime)
            ? [runtimeCommand(selected, shard)]
            : []),
          ...tier1Commands(name, tier1),
        ],
      ]),
    ),
    database: [
      ...(scope.databaseTests ? [["test-db", [...command("test-db")[1], "--database-only"]]] : []),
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
    const files = runtimeFiles(changed) ?? [];
    console.log(`${files.length} edited tier 0 runtime database files`);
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
    if (!changed && ["pull_request", "merge_group"].includes(process.env.GITHUB_EVENT_NAME))
      throw new Error("Cannot determine edited integrations without a usable base");
    const suites = share === "checks" ? everySuite : changeSuites(base, changed);
    const namesEdited = process.env.GITHUB_EVENT_NAME !== "push";
    const commands = shareCommands(
      share,
      scope,
      suites,
      runtimeFiles(changed) ?? [],
      namesEdited ? edited.tier1 : {},
      changed && TEST_SHARES.includes(share)
        ? affectedTests(affectedPackages(base), changed)
        : undefined,
    );
    const tier = process.env.CLOCKGROVE_TEST_TIER || "0";
    console.log(
      `tier ${tier}; ${commands.map(([name]) => name).join(", ") || "nothing this change can affect"}`,
    );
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
