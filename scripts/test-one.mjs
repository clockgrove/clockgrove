import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { root, TEST_FILE, tierListDirectories, tierListDirectory } from "./test-tiers.mjs";

const [input, ...args] = process.argv.slice(2);
if (input === undefined) {
  console.log("No test file supplied. Nothing to run.");
  process.exit(0);
}

const file = path.resolve(root, input);
const relative = path.relative(root, file).replaceAll("\\", "/");
const owner = tierListDirectory(file);
if (
  !owner ||
  !tierListDirectories().includes(owner) ||
  !TEST_FILE.test(file) ||
  !statSync(file, { throwIfNoEntry: false })?.isFile()
) {
  console.error(`Not a test file: ${input}`);
  process.exit(1);
}

const { parseCLI } = await import("vitest/node");
const { filter, options } = parseCLI(["vitest", "run", file, ...args]);
if (
  filter.length !== 1 ||
  options["--"].length ||
  options.config ||
  options.root ||
  options.watch
) {
  console.error(
    "Supply exactly one test file and its Vitest options. The suite sets the config and root.",
  );
  process.exit(1);
}

function suite() {
  // test:replay supplies a directory filter which would also select the other replay files.
  if (relative.startsWith("tests/replay/")) return [root, "exec", "vitest", "run"];
  if (relative.startsWith("tests/cloud/")) return [root, "run", "test:cloud", "local", "--"];
  if (relative === "apps/runtime/test/load-curves.long-run.test.ts") {
    return [owner, "exec", "vitest", "run", "--config", "vitest.load-curves.config.ts"];
  }
  if (/\.long-run\.test\.ts$/u.test(file)) return [owner, "run", "test:long-run"];
  // test:db names its PostgreSQL files through the same config as test:runtime.
  if (relative.startsWith("apps/runtime/") && /\.postgres\.test\.ts$/u.test(file)) {
    return [root, "run", "test:runtime"];
  }
  const cwd = owner === path.join(root, "tests") ? path.join(root, "packages/testkit") : owner;
  return [cwd, "run", "test"];
}

const [cwd, ...command] = suite();
const reporter = path.join(import.meta.dirname, "test-one-reporter.mjs");
const result = spawnSync(
  "pnpm",
  [
    ...command,
    file,
    ...args,
    ...(options.reporter ? [] : ["--reporter=default"]),
    `--reporter=${reporter}`,
  ],
  {
    cwd,
    stdio: "inherit",
    env: { ...process.env, CLOCKGROVE_SELECTED_TEST: file },
  },
);
if (result.error) throw result.error;
if (result.signal) process.kill(process.pid, result.signal);
process.exitCode = result.status ?? 1;
