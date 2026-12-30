// One runtime clock (issue 625): every `.ts` file under apps/runtime/src reads the current wall-clock
// time through apps/runtime/src/clock.ts, so a test harness can move it and alarms convert through
// `toPlatform`/`fromPlatform`. `Date.now` (called or passed as a function) and `new Date` with no
// arguments are refused everywhere there except the clock's own module. Comments and strings do not
// match: the files are parsed. `pnpm check` runs this through scripts/check-boundaries.mjs.

import assert from "node:assert/strict";
import ts from "typescript";
import { parseSource } from "./boundary-run.mjs";
import { sourceFiles } from "./check-browser-tests.mjs";
import { contents, prove } from "./rule-proofs.mjs";

const SOURCE = /^apps\/runtime\/src\/.+\.ts$/u;
const CLOCK = "apps/runtime/src/clock.ts";
const PROBLEM = "reads the wall clock directly; use apps/runtime/src/clock.ts (issue 625)";

const isDate = (node) => ts.isIdentifier(node) && node.text === "Date";

/** One problem per direct wall-clock read in a runtime source file outside the clock module. */
export function runtimeClockProblems(files) {
  const problems = [];
  for (const [file, source] of files) {
    if (!SOURCE.test(file) || file === CLOCK) continue;
    const tree = parseSource(file, source);
    const visit = (node) => {
      const direct =
        (ts.isPropertyAccessExpression(node) &&
          isDate(node.expression) &&
          node.name.text === "now") ||
        (ts.isNewExpression(node) && isDate(node.expression) && !node.arguments?.length);
      if (direct)
        problems.push(
          `${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${PROBLEM}`,
        );
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return problems;
}

export async function checkRuntimeClock(root) {
  await prove(
    import.meta.url,
    "controls",
    contents(["scripts/check-browser-tests.mjs"]),
    async () => {
      // Negative control: `Date.now()`, a passed `Date.now`, `new Date()` and `new Date` are refused; a
      // dated `new Date(at)`, comments, strings, the clock module and files outside the runtime are not.
      assert.deepEqual(
        runtimeClockProblems([
          [
            "apps/runtime/src/a.ts",
            [
              "const a = Date.now();",
              "const b = { now: Date.now };",
              "const c = new Date();",
              "const d = new Date;",
              "const e = new Date(a); // Date.now()",
              'const f = "new Date()";',
            ].join("\n"),
          ],
          [CLOCK, "export const now = () => Date.now();"],
          ["packages/kernel/src/b.ts", "Date.now();"],
        ]),
        [
          `apps/runtime/src/a.ts:1: ${PROBLEM}`,
          `apps/runtime/src/a.ts:2: ${PROBLEM}`,
          `apps/runtime/src/a.ts:3: ${PROBLEM}`,
          `apps/runtime/src/a.ts:4: ${PROBLEM}`,
        ],
        "runtime clock negative control",
      );
    },
  );
  const files = await sourceFiles(root, (file) => SOURCE.test(file));
  const problems = runtimeClockProblems(files);
  assert.deepEqual(problems, [], problems.join("\n"));
  console.log(
    `runtime clock: ${files.filter(([file]) => file !== CLOCK).length} runtime source files read no wall clock outside ${CLOCK}`,
  );
}
