#!/usr/bin/env node
// A document's word budget is a line that ends each of its sections, `[word-budget]: # (72)`: a
// Markdown link reference definition nothing refers to, so no renderer shows it. It covers the words
// above it, up to the budget line before, counted as `wc -w` counts them; the document's budget is
// their sum. Each section has its own so that two changes to different sections meet in no line. A
// section is what follows a heading; a heading with nothing under it counts with the next one. A
// document that had a budget on the base commit keeps one, also when it is renamed. Runs first in
// `pnpm check`, so a section that grows past its budget fails in about a second, before the slower
// checks and before `pnpm test` (tests/ci/regressions.test.mjs asserts the same through overBudget).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { baseCommit } from "./check-test-budget.mjs";

const form = "[word-budget]: # (<words>)";
// Changed only by hand-over (AGENTS.md's skills, GitHub's instructions), so one line for the whole
// document is taken there too.
const handedOver = /^\.(?:agents|github)\//u;
const countWords = (text) => text.split(/[ \t\n\r\f\v]+/u).filter(Boolean).length;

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

/**
 * What is wrong with a document's budget lines, as "line: problem". Headings in code are none, and
 * front matter and comments are no text of a section.
 */
function budgetProblems(text, everySection) {
  const problems = [];
  let words = 0;
  let written = 0;
  let section = 1;
  let fence;
  let comment = false;
  const lines = text.split("\n");
  const frontMatter = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const unbudgeted = () =>
    problems.push(`${section}: this section needs its own last line, [word-budget]: # (${words})`);
  for (const [index, line] of lines.entries()) {
    if (line.startsWith("[word-budget]:")) {
      const budget = /^\[word-budget\]: # \((\d+)\)$/u.exec(line)?.[1];
      if (budget === undefined) problems.push(`${index + 1}: a budget line reads ${form}`);
      else if (words > Number(budget))
        problems.push(`${index + 1}: ${words} words, budget ${budget}`);
      words = written = 0;
      continue;
    }
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    const heading = !fence && !comment && /^#{1,6} /u.test(line);
    if (mark && !fence) fence = mark[1];
    else if (mark?.[1].startsWith(fence) && mark[2].trim() === "") fence = undefined;
    if (heading) {
      if (everySection && written > 0) {
        unbudgeted();
        words = written = 0;
      }
      section = index + 1;
    }
    const count = countWords(line);
    words += count;
    if (!fence && line.startsWith("<!--")) comment = true;
    if (!heading && !comment && index > frontMatter) written += count;
    if (line.includes("-->")) comment = false;
  }
  if (words > 0) unbudgeted();
  return problems;
}

/** What is wrong with the documents' budgets, as "file:line: words words, budget budget" lines. */
export function overBudget(root) {
  return budgeted(root).flatMap((file) =>
    budgetProblems(readFileSync(path.join(root, file), "utf8"), !handedOver.test(file)).map(
      (problem) => `${file}:${problem}`,
    ),
  );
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
    console.error(`Word budgets (each section's own ${form} line):\n${problems.join("\n")}`);
    process.exit(1);
  }
}
