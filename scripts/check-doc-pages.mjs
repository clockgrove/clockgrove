// A document split into pages, `docs/x.md` with pages `docs/x/*.md`, ends with a `## Pages` section
// that lists them: one line per page, `- [the page's title](x/page.md)`, sorted by file name, and
// nothing else but a leftover `[word-budget]` line. A new subject is a new page and its line, so unrelated changes
// meet in neither. Any `x.md` beside a directory `x` that holds Markdown files
// is such a document.
// A package's docs are found by their folder: AGENTS.md links no file in a package's docs/, and a
// package's README none in its own, since every new document would edit such a list.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** What is wrong with the page lists and package links of `files` (repository-relative); `read` returns a file's text. */
export function documentationPageProblems(files, read) {
  const pagesOf = new Map();
  for (const file of [...files].sort()) {
    const document = `${path.posix.dirname(file)}.md`;
    if (file.endsWith(".md") && files.has(document))
      pagesOf.set(document, [...(pagesOf.get(document) ?? []), file]);
  }
  const linked = [...files].flatMap((file) => {
    const own = file === "AGENTS.md" ? "[^/]+" : /^packages\/([^/]+)\/README\.md$/u.exec(file)?.[1];
    if (own === undefined) return [];
    const single = new RegExp(`^packages/${own}/docs/.`, "u");
    return [...read(file).matchAll(/\](?:\(|:\s*)([^)\s]+)/gu)]
      .map(([, link]) => path.posix.join(path.posix.dirname(file), link))
      .filter((target) => single.test(target))
      .map((target) => `${file}: link ${path.posix.dirname(target)}/, not ${target}`);
  });
  const unlisted = [...pagesOf].flatMap(([document, pages]) => {
    const directory = path.posix.basename(document, ".md");
    const expected = pages.map((page) => {
      const title = /^# (.+)$/mu.exec(read(page))?.[1];
      return `- [${title}](${directory}/${path.posix.basename(page)})`;
    });
    // Every line of the section counts, so no other spelling of a link can hide an entry.
    const lines = read(document).split("\n");
    const heading = lines.indexOf("## Pages");
    const listed = lines
      .slice(heading === -1 ? lines.length : heading + 1)
      .filter((line) => line.trim() !== "" && !line.startsWith("[word-budget]:"));
    if (listed.join("\n") === expected.join("\n")) return [];
    return [`${document}: its last section, ## Pages, must be exactly\n${expected.join("\n")}`];
  });
  return [...linked, ...unlisted];
}

export function checkDocumentationPages(root) {
  const files = new Set(
    execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.md"],
      { cwd: root, encoding: "utf8" },
    )
      .split("\0")
      .filter((name) => name !== "" && existsSync(path.join(root, name))),
  );
  const problems = documentationPageProblems(files, (file) =>
    readFileSync(path.join(root, file), "utf8"),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
}
