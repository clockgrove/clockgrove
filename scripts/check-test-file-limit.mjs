// Per-file time limit (docs/runbooks/testing.md): every test config loads scripts/test-file-limit.mjs,
// which, on GitHub's runners, fails a test file that runs longer than scripts/test-file-limit.json allows. The tier defaults
// stay within the default ceiling; the owner can raise a named file limit. Long runs (*.long-run.test.*) are exempt as a class, and the limit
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
import { allTierEntries, TEST_FILE, TIER_LIST, TIERS, tierListDirectories } from "./test-tiers.mjs";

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

/**
 * One problem per tier budget above the per-file limit. Raising a budget is the owner's call: the
 * file is a Pendulum protected path, so no Objective's worker changes it.
 */
export function limitProblems(list, entries = []) {
  const problems = [];
  for (const key of ["tierSeconds"])
    for (const [tier, seconds] of Object.entries(list[key] ?? {})) {
      if (seconds > list.limitSeconds)
        problems.push(
          `${LIST}: tierSeconds of tier ${tier} ${seconds} is over limitSeconds ${list.limitSeconds}`,
        );
    }
  const tiers = new Map(entries);
  for (const [file, seconds] of Object.entries(list.fileSeconds ?? {})) {
    const entry = tiers.get(file);
    if (!entry || LONG_RUN_FILE.test(file))
      problems.push(`${LIST}: fileSeconds names an unlisted or exempt file: ${file}`);
    else if (!Number.isSafeInteger(seconds) || seconds <= list.tierSeconds[entry.tier])
      problems.push(`${LIST}: ${file} needs an integer allowance above its tier limit`);
  }
  return problems;
}

// A claim states what the file protects: one that only repeats the file's name says nothing.
const bare = (text) => text.toLowerCase().replace(/[^a-z0-9]/gu, "");
const fileNames = (file) => {
  const name = file.split("/").pop();
  return new Set([name, name.replace(/\.test\.[cm]?[jt]sx?$/u, "")].map(bare));
};

/**
 * One problem per test file no tier list names, per listed file that is not a test file, and per
 * entry without a known tier, a claim of its own or its measured seconds, or above tier 0 without
 * a reason. A claim that repeats the file's name, or that another file also claims, is no claim.
 */
export function tierListProblems(testFiles, entries) {
  const problems = [];
  const claimants = new Map();
  for (const [file, { claim }] of entries)
    if (typeof claim === "string" && claim.trim())
      claimants.set(claim.trim(), [...(claimants.get(claim.trim()) ?? []), file]);
  const listed = new Set(entries.map(([file]) => file));
  const present = new Set(testFiles);
  for (const file of testFiles)
    if (!listed.has(file))
      problems.push(
        `${file}: no tier; list it with its tier and claim in its package's ${TIER_LIST}`,
      );
  for (const [file, entry] of entries) {
    if (!present.has(file))
      problems.push(`${file}: listed in a ${TIER_LIST}, but no such test file`);
    if (!TIERS.includes(entry.tier))
      problems.push(`${file}: tier ${entry.tier} is not one of ${TIERS.join(", ")}`);
    if (typeof entry.claim !== "string" || entry.claim.trim() === "")
      problems.push(`${file}: no claim`);
    else if (fileNames(file).has(bare(entry.claim)))
      problems.push(`${file}: its claim repeats the file name; state what it protects`);
    else if (claimants.get(entry.claim.trim()).length > 1)
      problems.push(
        `${file}: its claim is also ${claimants
          .get(entry.claim.trim())
          .filter((other) => other !== file)
          .join(", ")}'s; state what this file protects`,
      );
    if (typeof entry.seconds !== "number") problems.push(`${file}: no measured seconds`);
    if (entry.tier > 0 && !entry.reason?.trim())
      problems.push(`${file}: tier ${entry.tier} needs a reason`);
  }
  return problems;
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
    moduleExemptionProblems("export const LONG_RUN_FILE = /\\.long-run\\.test\\./u;"),
    [
      `${MODULE}: does not declare \`${LONG_RUN_DECLARATION}\`, the class ${LIST} is checked against`,
    ],
    "per-file limit long-run pattern negative control",
  );
  assert.deepEqual(
    tierListProblems(
      ["a/test/x.test.ts", "a/test/y.test.ts"],
      [
        ["a/test/x.test.ts", { tier: 1, seconds: 2, claim: "Keeps x whole" }],
        ["a/test/z.test.ts", { tier: 0, seconds: 1, claim: " " }],
        ["a/test/name.long-run.test.ts", { tier: 0, seconds: 1, claim: "Name.long-run.test.ts" }],
        ["a/test/v.test.ts", { tier: 0, seconds: 1, claim: "Shared" }],
        ["a/test/w.test.ts", { tier: 0, seconds: 1, claim: "Shared" }],
      ],
    ),
    [
      `a/test/y.test.ts: no tier; list it with its tier and claim in its package's ${TIER_LIST}`,
      "a/test/x.test.ts: tier 1 needs a reason",
      `a/test/z.test.ts: listed in a ${TIER_LIST}, but no such test file`,
      "a/test/z.test.ts: no claim",
      `a/test/name.long-run.test.ts: listed in a ${TIER_LIST}, but no such test file`,
      "a/test/name.long-run.test.ts: its claim repeats the file name; state what it protects",
      `a/test/v.test.ts: listed in a ${TIER_LIST}, but no such test file`,
      "a/test/v.test.ts: its claim is also a/test/w.test.ts's; state what this file protects",
      `a/test/w.test.ts: listed in a ${TIER_LIST}, but no such test file`,
      "a/test/w.test.ts: its claim is also a/test/v.test.ts's; state what this file protects",
    ],
    "tier list negative control",
  );
  assert.deepEqual(
    limitProblems({ limitSeconds: 60, tierSeconds: { 0: 61 } }),
    [`${LIST}: tierSeconds of tier 0 61 is over limitSeconds 60`],
    "tier budget over the per-file limit negative control",
  );
  assert.deepEqual(
    limitProblems(
      {
        limitSeconds: 60,
        tierSeconds: { 2: 60 },
        fileSeconds: { "missing.test.ts": 75, "x.test.ts": 0 },
      },
      [["x.test.ts", { tier: 2 }]],
    ),
    [
      `${LIST}: fileSeconds names an unlisted or exempt file: missing.test.ts`,
      `${LIST}: x.test.ts needs an integer allowance above its tier limit`,
    ],
    "named limits must apply to a listed test and remain finite",
  );
  const configs = await sourceFiles(root, (file) => CONFIG.test(file));
  const testFiles = (await sourceFiles(root, (file) => TEST_FILE.test(file))).map(([file]) => file);
  const list = JSON.parse(await readFile(path.join(root, LIST), "utf8"));
  const entries = allTierEntries(tierListDirectories());
  const problems = [
    ...moduleExemptionProblems(await readFile(path.join(root, MODULE), "utf8")),
    ...configLimitProblems(configs),
    ...limitProblems(list, entries),
    ...tierListProblems(testFiles, entries),
  ];
  assert.deepEqual(problems, [], problems.join("\n"));
  console.log(
    `test file limit: ${list.limitSeconds} s default, ${Object.keys(list.fileSeconds ?? {}).length} named allowances; ${testFiles.length} test files, each with one tier`,
  );
}
