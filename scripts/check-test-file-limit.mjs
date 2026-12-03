// Per-file time limit (docs/runbooks/testing.md): every test config loads scripts/test-file-limit.mjs,
// which fails a test file that runs longer than scripts/test-file-limit.json allows. The limit
// cannot rise above the base's. Long runs (*.long-run.test.*) are exempt as a class, and the limit
// module must declare the same pattern as this check. The long-run and load-curve configs, which nightly Qualification runs, load the
// module like the rest, so their other files are held to it; only the scripts' session and evaluation
// configs (scripts/*.vitest.config.ts), which no CI test run uses (goldens-regenerate.vitest.config.ts
// runs conformance.test.ts for `pnpm run goldens:regenerate` only), do not.
// `pnpm check` runs this through scripts/check-boundaries.mjs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { sourceFiles } from "./check-browser-tests.mjs";
import { baseCommit, git } from "./check-test-budget.mjs";

const LIST = "scripts/test-file-limit.json";
const MODULE = "scripts/test-file-limit.mjs";
const RULE = "every test file runs within the per-file limit (docs/runbooks/testing.md)";
const CONFIG = /(?:^|\/)vitest(?:\.[\w-]+)*\.(?:config|workspace)\.[cm]?[jt]s$/u;
const UNLIMITED = /^scripts\//u;
// The same pattern as LONG_RUN_FILE in scripts/test-file-limit.mjs, which imports Vitest's hooks and so
// cannot be loaded here; moduleExemptionProblems holds the two copies equal by reading its source.
const LONG_RUN_FILE = /\.long-run\.test\.[cm]?[jt]s$/u;
const LONG_RUN_DECLARATION = `export const LONG_RUN_FILE = ${LONG_RUN_FILE};`;

/** One problem when the limit module does not declare this check's long-run pattern. */
export function moduleExemptionProblems(source) {
  return source.split("\n").some((line) => line.trim() === LONG_RUN_DECLARATION)
    ? []
    : [
        `${MODULE}: does not declare \`${LONG_RUN_DECLARATION}\`, the class ${LIST} is checked against`,
      ];
}

/** One problem per `test` options block that does not load the limit module. */
export function configLimitProblems(files) {
  const problems = [];
  for (const [file, source] of files) {
    if (!CONFIG.test(file) || UNLIMITED.test(file)) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const constants = new Map();
    const loads = (element) =>
      (ts.isIdentifier(element) ? (constants.get(element.text) ?? "") : element.getText()).includes(
        path.basename(MODULE),
      );
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
        constants.set(node.name.text, node.initializer.getText());
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText() === "test" &&
        ts.isObjectLiteralExpression(node.initializer)
      ) {
        const names = new Map(
          node.initializer.properties
            .filter((property) => ts.isPropertyAssignment(property))
            .map((property) => [property.name.getText(), property.initializer]),
        );
        const setup = names.get("setupFiles");
        if (
          !names.has("projects") &&
          !(setup && ts.isArrayLiteralExpression(setup) && setup.elements.some(loads))
        )
          problems.push(
            `${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}: test does not load ${MODULE}; ${RULE}`,
          );
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return problems;
}

/** One problem when the limit rises above the base's. */
export function limitProblems(list, baseList) {
  return baseList && list.limitSeconds > baseList.limitSeconds
    ? [`${LIST}: limitSeconds ${list.limitSeconds} raises the base's ${baseList.limitSeconds}`]
    : [];
}

export async function checkTestFileLimit(root) {
  // Negative controls: a config block without the module (a long-run config's included), a raised
  // limit and a limit module whose long-run pattern differs from this one are refused; a workspace's
  // projects block, a constant and a scripts session config are not.
  assert.deepEqual(
    configLimitProblems([
      [
        "vitest.workspace.ts",
        `const limit = "x/${MODULE}";\nexport default { test: { projects: [{ test: { setupFiles: [limit] } }, { test: {} }] } };`,
      ],
      ["packages/kernel/vitest.long-run.config.ts", "export default { test: {} };"],
      ["scripts/record-scene-messages.vitest.config.ts", "export default { test: {} };"],
    ]),
    [
      `vitest.workspace.ts:2: test does not load ${MODULE}; ${RULE}`,
      `packages/kernel/vitest.long-run.config.ts:1: test does not load ${MODULE}; ${RULE}`,
    ],
    "per-file limit config negative control",
  );
  assert.deepEqual(
    limitProblems({ limitSeconds: 61 }, { limitSeconds: 60 }),
    [`${LIST}: limitSeconds 61 raises the base's 60`],
    "per-file limit raised-limit negative control",
  );
  assert.deepEqual(
    moduleExemptionProblems("export const LONG_RUN_FILE = /\\.long-run\\.test\\./u;"),
    [
      `${MODULE}: does not declare \`${LONG_RUN_DECLARATION}\`, the class ${LIST} is checked against`,
    ],
    "per-file limit long-run pattern negative control",
  );
  const configs = await sourceFiles(root, (file) => CONFIG.test(file));
  const list = JSON.parse(await readFile(path.join(root, LIST), "utf8"));
  const base = baseCommit(root);
  const baseSource = base && git(root, ["show", `${base}:${LIST}`]);
  const problems = [
    ...moduleExemptionProblems(await readFile(path.join(root, MODULE), "utf8")),
    ...configLimitProblems(configs),
    ...limitProblems(list, baseSource ? JSON.parse(baseSource) : undefined),
  ];
  assert.deepEqual(problems, [], problems.join("\n"));
  console.log(
    `test file limit: ${list.limitSeconds} s per file, no exceptions${baseSource ? "" : " (no base list to compare)"}`,
  );
}
