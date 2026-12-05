// Package scripts run what they list (issue 707): every test file a workspace package.json script
// names exists, so a deleted or renamed test cannot drop silently out of a focused command. A
// file resolves from the package directory, or from `--root <dir>` in the same command. Directory
// and filter arguments are not checked. A synthetic script naming a missing file is the negative
// control. `pnpm check` runs this through scripts/check-boundaries.mjs.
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

/** The root and every pnpm-workspace.yaml package, as {dir, scripts}. */
async function workspaceManifests(root) {
  const { packages = [] } = parse(await readFile(path.join(root, "pnpm-workspace.yaml"), "utf8"));
  const dirs = ["."];
  for (const glob of packages) {
    if (glob.endsWith("/*")) {
      const parent = glob.slice(0, -2);
      const entries = await readdir(path.join(root, parent), { withFileTypes: true });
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
      manifests.push({ dir, scripts: JSON.parse(await readFile(file, "utf8")).scripts });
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
  const problems = scriptTestFileProblems(root, await workspaceManifests(root), existsSync);
  assert.deepEqual(
    problems,
    [],
    `package scripts name missing test files:\n${problems.join("\n")}`,
  );
}
