// A document split into pages, `docs/x.md` with pages `docs/x/*.md`, lists them: one line per page,
// `- [the page's title](x/page.md)`, sorted by file name. A new subject is a new page and its line,
// so unrelated changes meet in neither. Any `x.md` beside a directory `x` that holds Markdown files
// is such a document.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** What is wrong with the page lists of `files` (repository-relative); `read` returns a file's text. */
export function documentationPageProblems(files, read) {
  const pagesOf = new Map();
  for (const file of [...files].sort()) {
    const document = `${path.posix.dirname(file)}.md`;
    if (file.endsWith(".md") && files.has(document))
      pagesOf.set(document, [...(pagesOf.get(document) ?? []), file]);
  }
  return [...pagesOf].flatMap(([document, pages]) => {
    const directory = path.posix.basename(document, ".md");
    const expected = pages.map((page) => {
      const title = /^# (.+)$/mu.exec(read(page))?.[1];
      return `- [${title}](${directory}/${path.posix.basename(page)})`;
    });
    const listed = read(document)
      .split("\n")
      .filter((line) => line.startsWith("- [") && line.includes(`](${directory}/`));
    if (listed.join("\n") === expected.join("\n")) return [];
    return [`${document}: its list of pages must be exactly\n${expected.join("\n")}`];
  });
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
