#!/usr/bin/env node
// Each doc listed in scripts/doc-word-budgets.json stays within its `wc -w` word count. Runs first
// in `pnpm check`, so a doc that grows past its budget fails in under a second, before the slower
// checks and before `pnpm test` (tests/ci/regressions.test.mjs asserts the same through overBudget).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The listed docs over their budgets, as "file: words words, budget budget" lines. */
export function overBudget(root) {
  const budgets = JSON.parse(
    readFileSync(path.join(root, "scripts/doc-word-budgets.json"), "utf8"),
  );
  const over = [];
  for (const [file, budget] of Object.entries(budgets)) {
    const words = readFileSync(path.join(root, file), "utf8")
      .split(/[ \t\n\r\f\v]+/u)
      .filter(Boolean).length;
    if (words > budget) over.push(`${file}: ${words} words, budget ${budget}`);
  }
  return over;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const over = overBudget(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  if (over.length > 0) {
    console.error(
      `Docs over their word budget (scripts/doc-word-budgets.json):\n${over.join("\n")}`,
    );
    process.exit(1);
  }
}
