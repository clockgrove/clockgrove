import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { resolveRow, rowReason } from "../../scripts/ci/qualify-wave4-evidence.mjs";

// Issue 357: a Wave 4 row is proven only by cited tests that ran and passed in the run's reports.
const root = new URL("../../", import.meta.url);
const matrix = JSON.parse(readFileSync(new URL("scripts/ci/qualify-wave4-scenarios.json", root)));
const file = "apps/web/test/boundaries.test.mjs";
const row = { id: "X", coverage: "full", evidence: [{ file, test: "outer inner" }] };
const report = (status, fullName = "outer inner") => ({
  testResults: [{ name: new URL(file, root).pathname, assertionResults: [{ fullName, status }] }],
});
const resolve = (results) => resolveRow(row, { suiteOf: () => "test:scene", results }).status;

it("proves a row only when every cited test passed in the suite's report", () => {
  expect(resolve({ "test:scene": report("passed") })).toBe("passed");
  for (const status of ["skipped", "pending", "todo", "failed"])
    expect(resolve({ "test:scene": report(status) })).toBe("failed");
  expect(resolve({ "test:scene": report("passed", "outer renamed") })).toBe("failed");
  expect(resolve({ "test:scene": { testResults: [] } })).toBe("failed");
  expect(resolve({ "test:scene": null })).toBe("failed");
  // A native-owner test is skipped in the main run and passes in its child run's report.
  expect(resolve({ "test:scene": [report("skipped"), report("passed")] })).toBe("passed");
  expect(resolve({ "test:scene": [report("skipped"), report("failed")] })).toBe("failed");
  const outside = resolveRow(row, { suiteOf: () => undefined, results: {} });
  expect([outside.status, outside.evidence[0].result]).toEqual([
    "deviation",
    "outside-wave4-suites",
  ]);
  // Of two cited tests, only the one that did not pass is named, with its row and result.
  const pair = { ...row, evidence: [{ file, test: "outer kept" }, ...row.evidence] };
  const failures = (...assertionResults) =>
    resolveRow(pair, {
      suiteOf: () => "test:scene",
      results: {
        "test:scene": {
          testResults: [{ name: new URL(file, root).pathname, assertionResults }],
        },
      },
    });
  const kept = { fullName: "outer kept", status: "passed" };
  const named = (result) => [`X: ${file} › "outer inner" ${result}`];
  const missing = named("missing (deleted, renamed or not run)");
  const cases = [
    // `it.skip` in the source: the report lists it as skipped.
    [[kept, { fullName: "outer inner", status: "skipped" }], named("skipped")],
    // Renamed: the report lists another full name.
    [[kept, { fullName: "outer renamed", status: "passed" }], missing],
    // Deleted: the file's report has no such assertion.
    [[kept], missing],
  ];
  for (const [results, expected] of cases)
    expect(failures(...results)).toMatchObject({ status: "failed", failures: expected });
  const absent = resolveRow(pair, { suiteOf: () => "test:scene", results: { "test:scene": null } });
  expect(absent.failures).toEqual([
    `X: ${file} › "outer kept" missing (deleted, renamed or not run)`,
    ...missing,
  ]);
  expect(failures(kept, { fullName: "outer inner", status: "passed" })).not.toHaveProperty(
    "failures",
  );
  // A failed row that declares a deviation (a matrix row such as F6) or cites a test outside the
  // §15.1 suites still names its failing test, ahead of that text, in its reason and blocker.
  const declared = resolveRow(
    { ...pair, coverage: "partial", deviation: "declared deviation" },
    { suiteOf: () => "test:scene", results: { "test:scene": null } },
  );
  expect(rowReason(declared)).toBe([...absent.failures, "declared deviation"].join("; "));
  const mixed = resolveRow(
    { ...row, evidence: [{ file: "elsewhere.test.ts", test: "kept" }, ...row.evidence] },
    {
      suiteOf: (cited) => (cited === file ? "test:scene" : undefined),
      results: { "test:scene": null },
    },
  );
  expect(rowReason(mixed)).toBe(
    `${missing[0]}; cited evidence outside the §15.1 suites, not run on this candidate: elsewhere.test.ts`,
  );
  expect(rowReason({ status: "deviation", deviation: "declared deviation" })).toBe(
    "declared deviation",
  );
  expect(rowReason({ status: "gap" })).toBe("cited evidence failed or is missing");
});

/** Full names of a file's it/test calls: describe titles and the title joined by spaces. */
function testNames(source, name) {
  const names = [];
  const visit = (node, titles) => {
    let next = titles;
    if (ts.isCallExpression(node)) {
      let callee = node.expression;
      while (ts.isPropertyAccessExpression(callee) || ts.isCallExpression(callee))
        callee = callee.expression;
      const title = node.arguments[0];
      if (ts.isIdentifier(callee) && title && ts.isStringLiteralLike(title)) {
        if (callee.text === "describe") next = [...titles, title.text];
        else if (callee.text === "it" || callee.text === "test")
          // it.each titles carry a format placeholder, which Vitest fills per case.
          names.push([...titles, title.text].join(" "));
      }
    }
    ts.forEachChild(node, (child) => visit(child, next));
  };
  visit(ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true), []);
  return names.map(
    (full) =>
      new RegExp(`^${full.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace("%s", ".+")}$`, "u"),
  );
}

it("cites only tests that exist in their files", () => {
  const cited = [...matrix.scenarios, ...matrix.failureMatrix].flatMap(({ id, evidence }) =>
    evidence.map((entry) => ({ id, ...entry })),
  );
  const names = new Map();
  const missing = cited.filter(({ file, test }) => {
    if (!names.has(file))
      names.set(file, testNames(readFileSync(new URL(file, root), "utf8"), file));
    return !names.get(file).some((pattern) => pattern.test(test));
  });
  expect(missing).toEqual([]);
  expect(cited.every((entry) => entry.marker === undefined && typeof entry.test === "string")).toBe(
    true,
  );
});
