#!/usr/bin/env node
// A document's word budget is a line of its own, `[word-budget]: # (720)`: a Markdown link reference
// definition nothing refers to, so no renderer shows it. The document's other words, counted as
// `wc -w` counts them, stay within it. A document that had a budget on the base commit keeps one,
// also when it is renamed. Runs first in `pnpm check`, so a document that grows past its budget fails
// in about a second, before the slower checks and before `pnpm test` (tests/ci/regressions.test.mjs
// asserts the same through overBudget).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { baseCommit } from "./check-test-budget.mjs";

const budgetLine = /^\[word-budget\]:.*$/gmu;
const form = "[word-budget]: # (<words>)";

// `git grep` exits 1 when nothing matches; any other failure must not read as "no budgets".
function git(root, args, passing = [0]) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!passing.includes(result.status))
    throw new Error(`git ${args[0]} failed: ${result.error?.message ?? result.stderr}`);
  return result.stdout;
}

/** The Markdown files with a budget line, in the working tree or in `commit`. */
function budgeted(root, commit) {
  const where = commit ? [commit] : ["--untracked"];
  const pattern = ["-e", "^\\[word-budget\\]:"];
  return git(root, ["grep", "-lzE", ...pattern, ...where, "--", "*.md"], [0, 1])
    .split("\0")
    .filter(Boolean)
    .map((name) => (commit ? name.slice(commit.length + 1) : name));
}

/** The documents over their budgets, as "file: words words, budget budget" lines. */
export function overBudget(root) {
  const problems = [];
  for (const file of budgeted(root)) {
    const text = readFileSync(path.join(root, file), "utf8");
    const lines = text.match(budgetLine) ?? [];
    const budget = /^\[word-budget\]: # \((\d+)\)$/u.exec(lines[0] ?? "")?.[1];
    if (lines.length !== 1 || budget === undefined) {
      problems.push(`${file}: needs exactly one budget line, ${form}`);
      continue;
    }
    const words = text
      .replace(budgetLine, "")
      .split(/[ \t\n\r\f\v]+/u)
      .filter(Boolean).length;
    if (words > Number(budget)) problems.push(`${file}: ${words} words, budget ${budget}`);
  }
  return problems;
}

/** The documents with a budget in `base` that are still here, perhaps renamed, without one. */
export function lostBudget(root, base) {
  const kept = new Set(budgeted(root));
  const lost = budgeted(root, base).filter((file) => !kept.has(file));
  if (lost.length === 0) return [];
  const moves = git(root, ["diff", "-z", "--name-status", "-M", "--diff-filter=R", base]);
  const renamed = new Map(
    [...moves.matchAll(/R\d+\0([^\0]+)\0([^\0]+)\0/gu)].map(([, from, to]) => [from, to]),
  );
  return lost
    .map((file) => (existsSync(path.join(root, file)) ? file : renamed.get(file)))
    .filter((file) => file !== undefined && !kept.has(file))
    .map((file) => `${file}: lost the word budget it had on the base commit; restore its ${form}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const base = baseCommit(root);
  if (!base) console.log("word budgets: lost budgets not checked; no base commit");
  const problems = [...overBudget(root), ...(base ? lostBudget(root, base) : [])];
  if (problems.length > 0) {
    console.error(`Word budgets (each document's own ${form} line):\n${problems.join("\n")}`);
    process.exit(1);
  }
}
