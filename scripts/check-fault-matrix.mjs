// Wave 3 failure and recovery matrix (docs/runbooks/runtime.md, "Failure and recovery matrix").
// Each fault the matrix lists under `faults` maps to cases, and each case is tested by a named test
// that exists, deferred to a later wave, or proved by a hosted checklist item. `pnpm check` runs this, so deleting or renaming a
// cited test fails the check instead of silently leaving its case unproven.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { parseSource } from "./boundary-run.mjs";
import { prove } from "./rule-proofs.mjs";

const MATRIX = "scripts/ci/wave3-fault-matrix.json";
const FIELDS = { tested: ["file", "test", "command"], deferred: ["wave"], hosted: ["item"] };
const FORMS = { deferred: ["wave", /^Wave \d+$/u] };

/** The canonical command that runs a test file (docs/runbooks/development.md). */
function commandOf(file, databaseFiles) {
  if (databaseFiles.includes(file)) return "test:db";
  return /^apps\/runtime\/test\/.+\.postgres\.test\.ts$/u.test(file) ? "test:runtime" : "test";
}

/**
 * A Vitest call (`it`, `it.skipIf(...)`, `it.each(...)`, `test`, each also `.concurrent`) whose name is
 * exactly `name`, outside comments: the source is re-printed by TypeScript without them, so a commented-out test is not one.
 */
function declaresTest(path, source, name) {
  const file = parseSource(path, source, false);
  const code = ts.createPrinter({ removeComments: true }).printFile(file);
  const literal = JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(
    `\\b(?:it|test)(?:\\.\\w+\\((?:[^()]|\\([^()]*\\))*\\))?(?:\\.concurrent)?\\(\\s*${literal}`,
    "u",
  ).test(code);
}

/** Problems with the matrix, given the fault rows, each cited file's text and test:db's files. */
export function faultMatrixProblems(matrix, rows, sources, databaseFiles) {
  const problems = [];
  for (const [index, entry] of matrix.rows.entries()) {
    const at = `${MATRIX} case ${index + 1} (${entry.row}: ${entry.case})`;
    const fields = FIELDS[entry.disposition];
    if (!rows.includes(entry.row)) problems.push(`${at}: not a fault row`);
    if (typeof entry.case !== "string" || entry.case === "") problems.push(`${at}: no case`);
    if (fields === undefined) {
      problems.push(`${at}: disposition must be tested, deferred or hosted`);
      continue;
    }
    const keys = ["row", "case", "disposition", ...fields];
    if (
      Object.keys(entry).some((key) => !keys.includes(key)) ||
      fields.some((key) => typeof entry[key] !== "string" || entry[key] === "")
    ) {
      problems.push(`${at}: ${entry.disposition} needs exactly ${fields.join(", ")}`);
      continue;
    }
    const [field, form] = FORMS[entry.disposition] ?? [];
    if (form !== undefined && !form.test(entry[field]))
      problems.push(`${at}: ${field} ${entry[field]} does not match ${form}`);
    if (entry.disposition !== "tested") continue;
    const source = sources.get(entry.file);
    if (source === undefined) problems.push(`${at}: ${entry.file} does not exist`);
    else if (!declaresTest(entry.file, source, entry.test))
      problems.push(`${at}: ${entry.file} has no test named "${entry.test}"`);
    const command = commandOf(entry.file, databaseFiles);
    if (entry.command !== command)
      problems.push(`${at}: runs under ${command}, not ${entry.command}`);
  }
  for (const row of rows)
    if (!matrix.rows.some((entry) => entry.row === row))
      problems.push(`fault row "${row}" has no case in ${MATRIX}`);
  return problems;
}

export async function checkFaultMatrix(root) {
  const read = (file) => readFile(path.join(root, file), "utf8");
  const matrix = JSON.parse(await read(MATRIX));
  const rows = matrix.faults;
  assert(Array.isArray(rows) && rows.length > 0, `${MATRIX} lists no faults`);
  const { hosted } = JSON.parse(await read("scripts/ci/wave3-exit-checklist.json"));
  const expected = [
    {
      row: "DO creation, eviction, restart, local migration, and deployment",
      case: "Cloudflare eviction and deployment of a Durable Object",
      item: hosted[0],
    },
    {
      row: "Hyperdrive connection refusal, interruption, latency, and pool reuse",
      case: "Hyperdrive latency and pool reuse",
      item: hosted[2],
    },
    {
      row: "stale routing epoch and namespace version",
      case: "an instance under a superseded route-name version after a Cloudflare deployment",
      item: hosted[1],
    },
    {
      row: "Workflow step crash, retry, cancel, deploy, and result reconciliation",
      case: "Cloudflare Workflow deployment compatibility",
      item: hosted[5],
    },
  ];
  const actual = matrix.rows.filter((entry) => entry.disposition === "hosted");
  assert.equal(actual.length, expected.length, "unexpected hosted fault count");
  for (const { row, case: name, item } of expected)
    assert(
      actual.some((entry) => entry.row === row && entry.case === name && entry.item === item),
      `missing hosted fault: ${name} requires ${item}`,
    );
  const files = [...new Set(matrix.rows.flatMap((entry) => (entry.file ? [entry.file] : [])))];
  const sources = new Map(
    await Promise.all(files.map(async (file) => [file, await read(file).catch(() => undefined)])),
  );
  const databaseFiles = [
    ...(await read("scripts/database/test.mjs")).matchAll(
      /"(apps\/runtime\/test\/[\w.-]+\.postgres\.test\.ts)"/gu,
    ),
  ].map((match) => match[1]);
  await prove(import.meta.url, "controls", [], async () => {
    // Negative control: a renamed test, a commented-out test, an unknown disposition and an unmapped
    // row are each reported; a concurrent test is found.
    const tested = { row: "a", case: "c", disposition: "tested", test: "x", command: "test" };
    const control = faultMatrixProblems(
      {
        rows: [
          { ...tested, file: "f.test.ts" },
          { ...tested, file: "g.test.ts" },
          { ...tested, file: "h.test.ts" },
          { row: "a", case: "c", disposition: "proven" },
        ],
      },
      ["a", "b"],
      new Map([
        ["f.test.ts", 'it("kept x", () => {});'],
        ["g.test.ts", '// it("x", () => {});\n/* it("x", () => {}); */'],
        ["h.test.ts", 'it.skipIf(slow).concurrent("x", () => {});'],
      ]),
      [],
    );
    assert.equal(control.length, 4, `fault matrix negative control: ${control.join("; ")}`);
  });
  const problems = faultMatrixProblems(matrix, rows, sources, databaseFiles);
  assert.deepEqual(problems, [], problems.join("\n"));
  console.log(`fault matrix: ${matrix.rows.length} cases cover the ${rows.length} fault rows`);
}

if (import.meta.main) await checkFaultMatrix(path.resolve(import.meta.dirname, ".."));
