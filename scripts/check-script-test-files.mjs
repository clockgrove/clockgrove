// Package scripts run what they list (issue 707): every test file a workspace package.json script
// names exists, so a deleted or renamed test cannot drop silently out of a focused command. A
// file resolves from the package directory, or from `--root <dir>` in the same command. Directory
// and filter arguments are not checked. A runner a script starts with `node <file>.mjs` names its
// test files as quoted literals (scripts/database/test.mjs for `test:db`); each must exist from the
// repository root or from a workspace package directory, where a runner may start vitest. A
// synthetic script and a synthetic runner, each naming a missing file, are the negative controls.
// `pnpm check` runs this through scripts/check-boundaries.mjs.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

const TEST_FILE = /\.test\.(ts|mts|cts|tsx|js|mjs|cjs)$/u;

/** Problems for `manifests` ({dir, scripts}, dir relative to `root`) whose named test files `exists` rejects. */
export function scriptTestFileProblems(root, manifests, exists) {
  const problems = [];
  for (const { dir, scripts } of manifests) {
    const manifest = path.posix.join(dir, "package.json");
    for (const [name, script] of Object.entries(scripts ?? {})) {
      for (const command of script.split(/&&|;/u)) {
        const tokens = command
          .trim()
          .split(/\s+/u)
          .map((token) => token.replace(/^["']|["']$/gu, ""));
        const rootAt = tokens.indexOf("--root");
        const base = rootAt >= 0 && tokens[rootAt + 1] ? tokens[rootAt + 1] : ".";
        for (const token of tokens.filter((each) => TEST_FILE.test(each))) {
          if (!exists(path.resolve(root, dir, base, token))) {
            problems.push(`${manifest} ${name} names ${token}, which does not exist`);
          }
        }
      }
    }
  }
  return problems;
}

const QUOTED = /["'`]([^"'`\s$]+)["'`]/gu;

/** Each runner (`node <file>.mjs`) the `manifests` scripts start, relative to `root`. */
export function scriptRunners(manifests) {
  const runners = new Set();
  for (const { dir, scripts } of manifests) {
    for (const script of Object.values(scripts ?? {})) {
      for (const match of script.matchAll(/(?:^|[\s;&])node\s+([^\s;&]+\.mjs)(?=$|[\s;&])/gu)) {
        runners.add(path.posix.join(dir, match[1]));
      }
    }
  }
  return [...runners].sort();
}

/** Problems for the quoted test files in each runner's `source` that resolve under none of `bases`. */
export function runnerTestFileProblems(root, runners, bases, exists) {
  const problems = [];
  for (const { file, source } of runners) {
    for (const [, literal] of source.matchAll(QUOTED)) {
      if (
        TEST_FILE.test(literal) &&
        !bases.some((base) => exists(path.resolve(root, base, literal)))
      ) {
        problems.push(`${file} names ${literal}, which does not exist`);
      }
    }
  }
  return problems;
}

/** The root and every pnpm-workspace.yaml package, as {dir, scripts}. */
async function workspaceManifests(root) {
  const { packages = [] } = parse(await readFile(path.join(root, "pnpm-workspace.yaml"), "utf8"));
  const dirs = ["."];
  for (const glob of packages) {
    if (glob.endsWith("/*")) {
      const parent = glob.slice(0, -2);
      const entries = await readdir(path.join(root, parent), {
        withFileTypes: true,
      });
      dirs.push(
        ...entries.filter((entry) => entry.isDirectory()).map((entry) => `${parent}/${entry.name}`),
      );
    } else {
      assert.ok(!glob.includes("*"), `check-script-test-files: unsupported workspace glob ${glob}`);
      dirs.push(glob);
    }
  }
  const manifests = [];
  for (const dir of dirs) {
    const file = path.join(root, dir, "package.json");
    if (existsSync(file)) {
      manifests.push({
        dir,
        scripts: JSON.parse(await readFile(file, "utf8")).scripts,
      });
    }
  }
  return manifests;
}

export async function checkScriptTestFiles(root) {
  const control = scriptTestFileProblems(
    root,
    [
      {
        dir: "apps/runtime",
        scripts: {
          control:
            "vitest run test/present.test.ts 'test/missing.test.ts' && vitest run --root ../../packages/application test/x.test.ts",
        },
      },
    ],
    (file) => !file.endsWith("missing.test.ts"),
  );
  assert.deepEqual(
    control,
    ["apps/runtime/package.json control names test/missing.test.ts, which does not exist"],
    "check-script-test-files: the negative control must yield exactly one problem",
  );
  const runnerControl = runnerTestFileProblems(
    root,
    [
      {
        file: "scripts/control.mjs",
        source: 'run(["apps/runtime/test/present.test.ts", "apps/runtime/test/missing.test.ts"]);',
      },
    ],
    ["."],
    (file) => !file.endsWith("missing.test.ts"),
  );
  assert.deepEqual(
    runnerControl,
    ["scripts/control.mjs names apps/runtime/test/missing.test.ts, which does not exist"],
    "check-script-test-files: the runner negative control must yield exactly one problem",
  );
  const manifests = await workspaceManifests(root);
  const runners = [];
  for (const file of scriptRunners(manifests)) {
    if (existsSync(path.join(root, file))) {
      runners.push({
        file,
        source: await readFile(path.join(root, file), "utf8"),
      });
    }
  }
  assert.ok(
    runners.some(({ file }) => file === "scripts/database/test.mjs"),
    "check-script-test-files: test:db's runner scripts/database/test.mjs must be read",
  );
  const problems = [
    ...scriptTestFileProblems(root, manifests, existsSync),
    ...runnerTestFileProblems(
      root,
      runners,
      manifests.map(({ dir }) => dir),
      existsSync,
    ),
  ];
  assert.deepEqual(
    problems,
    [],
    `package scripts and their runners name missing test files:\n${problems.join("\n")}`,
  );
}
