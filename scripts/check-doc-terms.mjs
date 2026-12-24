#!/usr/bin/env node
// The words worlds are described in are defined on one page, which scripts/check-boundaries.mjs names
// in `pnpm check` (alone: `node scripts/check-doc-terms.mjs <page>`). "Copy", "seat", "beat" and
// "table" are plain English: no document under docs/ or a package's docs/ gives one a meaning of its
// own. Each document the page lists is there, listed once and in order, and links back to the page.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const published = "https://github.com/clockgrove/clockgrove/blob/main/";
const listHeading = "## Documents that use these words\n";
const scope = /^(?:docs|(?:apps|packages)\/[^/]+\/docs)\/.*\.md$/u;

const term = "(?:cop(?:y|ies)|seats?|beats?|tables?)";
const mark = "[*_\"'“”‘’]";
const an = "(?:an?|one|each|every)";
// What follows "is" when a sentence says what a word means, not what one such thing does.
const meaning =
  "(?:an?|the|one|any|each|every|what|where|when|how|who|whoever|whatever|someone|something|somewhere)";
const definitions = [
  // **Seat:** a place in a game. | "Seat" means … | A **seat** is …
  new RegExp(
    `(?:\\*\\*|__)${term}[.:]?(?:\\*\\*|__)[.:]?\\s+(?:is|are|means?|[-–—=]|\\p{L})`,
    "giu",
  ),
  new RegExp(`${mark}${term}${mark}+\\s+(?:is|are|means?|refers?\\s+to)\\s+(?!not\\b)`, "giu"),
  // A seat is a place in a game. | Seats are the places in a game.
  new RegExp(
    `(?<!\\b(?:at|by|for|from|in|of|on|to|with)\\s)\\b${an}\\s+${term}\\s+is\\s+${meaning}\\b`,
    "giu",
  ),
  new RegExp(`(?:^|[.!?:]\\s+)(?:[-*+]\\s+)?${term}\\s+are\\s+${meaning}\\b`, "gimu"),
  new RegExp(`\\b${term}\\s+(?:means|refers\\s+to|stands\\s+for)\\b`, "giu"),
  // - Seat: a place in a game.
  new RegExp(`^\\s*[-*+]\\s+${term}(?::|\\s*[–—]|\\s+-)\\s+\\p{L}`, "gimu"),
  // By seat we mean … | … is called a seat | we call it a seat
  new RegExp(`\\bby\\s+(?:an?\\s+)?${mark}*${term}${mark}*,?\\s+we\\s+mean\\b`, "giu"),
  new RegExp(
    `\\b(?:(?:is|are)\\s+(?:called|known\\s+as)|we\\s+call\\s+\\p{L}+(?:\\s+\\p{L}+)?)\\s+(?:an?\\s+)?${mark}*${term}\\b`,
    "giu",
  ),
  // A heading that is only the word. "Tables" heads a list of database tables.
  new RegExp(`^#{1,6}[ \\t]+${mark}*(?!tables\\b)${term}${mark}*[ \\t]*$`, "gimu"),
];
const glossaryRow = new RegExp(`^\\|\\s*${mark}*${term}${mark}*\\s*\\|([^|]*)`, "iu");
const delimiterRow = /^\|[ \t:|-]+$/u;

const blank = (text) => text.replace(/[^\n]/gu, " ");
// [label](destination), [label][reference] or [label]; an image's text is not prose.
const link = /(?<!!)\[((?:[^[\]]|\[[^[\]]*\])*)\]((?:\((?:[^()]|\([^()]*\))*\)|\[[^[\]]*\])?)/gu;
/** The document's prose, on the same lines: fenced code and code spans are names, not words, and a
 * link reads as its label. */
const prose = (source) =>
  source
    .replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?^ {0,3}\1[^\n]*$/gmu, blank)
    .replace(/(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])+?(?<!`)\1(?!`)/gu, blank)
    .replace(link, (_, label, target) => label + target.replace(/[^\n]/gu, ""));

/** Where `source` gives one of the four words a meaning of its own, as "line N: text". */
function definedTerms(source) {
  const text = prose(source);
  const lines = text.split("\n");
  const found = new Set();
  for (const pattern of definitions)
    for (const match of text.matchAll(pattern)) {
      const start = match.index + match[0].search(/\S/u);
      found.add(text.slice(0, start).split("\n").length);
    }
  lines.forEach((line, index) => {
    // A header row names its columns, and a row whose second cell is only code names a place.
    const row = glossaryRow.exec(line);
    if (row && /\p{L}/u.test(row[1]) && !delimiterRow.test(lines[index + 1] ?? ""))
      found.add(index + 1);
  });
  const original = source.split("\n");
  return [...found].sort((a, b) => a - b).map((line) => `${line}: ${original[line - 1].trim()}`);
}

const linksOf = (source) =>
  [...source.matchAll(/\]\(([^)\s]+)\)/gu)].map(([, destination]) => destination.split("#")[0]);
const resolve = (document, link) =>
  link.startsWith(published)
    ? link.slice(published.length)
    : path.posix.join(path.posix.dirname(document), link);

function documentTermProblems(files, read, page) {
  const problems = [];
  for (const file of files.filter((name) => scope.test(name)))
    for (const place of definedTerms(read(file)))
      problems.push(`${file}:${place}: defines a word that ${page} keeps as plain English`);
  if (!files.includes(page)) return [...problems, `${page} is missing`];
  const list = read(page).split(listHeading)[1];
  const listed = [...(list ?? "").matchAll(/^- \[[^\]]+\]\(([^)\s]+)\)/gmu)].map(([, link]) =>
    resolve(page, link),
  );
  if (listed.length === 0) problems.push(`${page} lists no documents`);
  if (listed.some((file, index) => index > 0 && listed[index - 1] >= file))
    problems.push(`${page} lists its documents out of order or twice`);
  for (const file of listed)
    if (!files.includes(file)) problems.push(`${page} lists ${file}, which is not here`);
    else if (!linksOf(read(file)).some((link) => resolve(file, link) === page))
      problems.push(`${file} is listed in ${page} and does not link to it`);
  return problems;
}

export function checkDocumentTerms(root, page) {
  const { status, stdout, stderr } = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.md"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (status !== 0) throw new Error(`git ls-files failed: ${stderr}`);
  const files = [...new Set(stdout.split("\0"))].filter(
    (name) => name !== "" && existsSync(path.join(root, name)),
  );
  const problems = documentTermProblems(
    files,
    (file) => readFileSync(path.join(root, file), "utf8"),
    page,
  );
  if (problems.length > 0) throw new Error(`Document terms:\n${problems.join("\n")}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    checkDocumentTerms(
      path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
      process.argv[2],
    );
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
