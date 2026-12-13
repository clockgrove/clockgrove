// Engine packages remain browser-free; game-target replay and host qualification are exceptions.
// Playwright or a browser launch anywhere here passes on a host that has browsers, then fails in CI.
// `pnpm check` runs this through scripts/check-boundaries.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";

const RULE = "the engine launches no browser: browser tests belong to the client repositories";
/** This check's own fixtures. An entry ending in "/" allows a directory. */
const ALLOWED = [
  "scripts/check-browser-tests.mjs",
  "templates/game-target/",
  "scripts/browser-host/test.mjs",
  "tests/browser-host/playwright.config.mjs",
  "tests/browser-host/host.spec.mjs",
];
const allows = (allowed, file) =>
  allowed.some((entry) => (entry.endsWith("/") ? file.startsWith(entry) : file === entry));
const usages = [
  [
    "imports",
    /(?:\bfrom|\bimport\s*\(?|\brequire(?:\.resolve)?\s*\()\s*["']((?:playwright(?:-core)?|@playwright\/test|@vitest\/browser[\w-]*)(?:\/[^"']*)?)["']/gu,
  ],
  [
    "calls",
    /\b(?:chromium|firefox|webkit)\s*\.\s*(?:launch|connect)\w*|\blaunchPersistentContext\b/gu,
  ],
];

/** One problem per use in the given [repository-relative path, source] pairs outside `allowed`. */
export function browserTestProblems(files, allowed) {
  const problems = [];
  for (const [file, source] of files) {
    if (allows(allowed, file)) continue;
    const code = source
      .split("\n")
      .map((line) => (/^\s*(?:\/\/|\/?\*)/u.test(line) ? "" : line))
      .join("\n");
    for (const [verb, pattern] of usages)
      for (const match of code.matchAll(pattern)) {
        const line = code.slice(0, match.index).split("\n").length;
        problems.push(`${file}:${line}: ${verb} ${match[1] ?? match[0]}; ${RULE}`);
      }
  }
  return problems;
}

/** [repository-relative path, source] for each tracked or unignored script that `keep` accepts. */
export async function sourceFiles(root, keep) {
  const files = [];
  for (const name of execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root },
  )
    .toString()
    .split("\0")
    .filter((file) => /\.[cm]?[jt]sx?$/u.test(file) && keep(file))) {
    try {
      files.push([name, await readFile(path.join(root, name), "utf8")]);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return files;
}

export async function checkBrowserTests(root) {
  // Negative control: the issue 800 replay's journey is refused under a runtime test directory and in a
  // tests/ci/ file, a helper's split dynamic import and launchServer are refused while a dependency
  // name and a comment are not. Only the checker and the game-target template may run browsers.
  // name and a comment are not. Exact host qualification paths pass; sibling files stay refused.
  const journey =
    'import { chromium } from "playwright";\nconst browser = await chromium.launch();\n';
  const helper =
    'expect(dependency).toBe("playwright");\n// import("playwright")\nconst { chromium } = await import(\n  "playwright");\nawait chromium.launchServer();\n';
  const misplaced = "apps/runtime/test/living-hall.journey.browser.test.ts";
  const regressions = "tests/ci/regressions.test.mjs";
  const support = "packages/testkit/src/browser.ts";
  const otherTemplate = "templates/other/scripts/replay.mjs";
  const unrelated = "tests/browser-host/unrelated.mjs";
  assert.deepEqual(
    browserTestProblems(
      [
        [misplaced, journey],
        [regressions, journey],
        [support, helper],
        ["templates/game-target/scripts/replay-quest.mjs", journey],
        [otherTemplate, journey],
        ...ALLOWED.map((file) => [file, journey]),
        [unrelated, journey],
      ],
      ALLOWED,
    ),
    [
      [misplaced, 1, "imports playwright"],
      [misplaced, 2, "calls chromium.launch"],
      [regressions, 1, "imports playwright"],
      [regressions, 2, "calls chromium.launch"],
      [support, 3, "imports playwright"],
      [support, 5, "calls chromium.launchServer"],
      [otherTemplate, 1, "imports playwright"],
      [otherTemplate, 2, "calls chromium.launch"],
      [unrelated, 1, "imports playwright"],
      [unrelated, 2, "calls chromium.launch"],
    ].map(([file, line, use]) => `${file}:${line}: ${use}; ${RULE}`),
    "browser test placement negative control",
  );
  const files = await sourceFiles(root, (file) => !allows(ALLOWED, file));
  const problems = browserTestProblems(files, ALLOWED);
  assert.deepEqual(problems, [], problems.join("\n"));
  console.log(`browser tests: ${files.length} source files launch none`);
}
