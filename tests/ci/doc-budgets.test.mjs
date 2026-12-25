// test-tier: 0
// test-seconds: 1.5
// test-claim: Each section of a document carries its own word budget: two branches that each add a
//   sentence to a different section, or change a different document's budget, merge without a
//   conflict, and the check names a section over its budget or without one, and a document that lost
//   the budget it had on the base commit
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { gitEnvironment } from "../../packages/create-clockgrove/src/git.mjs";

const scripts = fileURLToPath(new URL("../../scripts/", import.meta.url));
const doc = (words, budget) =>
  `# Title\n\n${"word ".repeat(words - 2).trim()}\n${budget ? `\n[word-budget]: # (${budget})\n` : ""}`;

let directory;
// A caller's GIT_DIR or GIT_INDEX_FILE (a hook's, say) must never point the fixture at its repository.
const run = (command, args, env = {}) =>
  spawnSync(command, args, {
    cwd: directory,
    encoding: "utf8",
    env: { ...gitEnvironment(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env },
  });
const git = (...args) => {
  const result = run("git", [
    "-c",
    "user.name=Doc",
    "-c",
    "user.email=doc@example.invalid",
    ...args,
  ]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result.stdout.trim();
};
const write = (file, text) => writeFile(path.join(directory, file), text);
const commit = async (files) => {
  for (const [file, text] of Object.entries(files)) await write(file, text);
  git("add", "-A");
  git("commit", "-qm", "change");
};
const check = (base) => {
  const { status, stderr } = run("node", ["scripts/check-doc-budgets.mjs"], {
    CONTRACT_BASE_COMMIT: base,
  });
  return { status, problems: stderr.split("\n").slice(1, -1) };
};

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "clockgrove-doc-budgets-"));
  await mkdir(path.join(directory, "scripts"));
  for (const name of ["check-doc-budgets.mjs", "check-test-budget.mjs"])
    await cp(path.join(scripts, name), path.join(directory, "scripts", name));
  git("init", "-q", "-b", "main");
  await commit({ "a.md": doc(10, 10), "b.md": doc(20, 20), "free.md": doc(30) });
});
afterEach(() => rm(directory, { recursive: true, force: true }));

it("merges two branches that each change a different document's budget", async () => {
  const base = git("rev-parse", "HEAD");
  for (const [branch, files] of [
    ["one", { "a.md": doc(11, 11) }],
    ["two", { "b.md": doc(22, 22) }],
  ]) {
    git("checkout", "-qb", branch, "main");
    await commit(files);
  }
  git("checkout", "-q", "main");
  for (const branch of ["one", "two"]) git("merge", "--no-ff", "-qm", `merge ${branch}`, branch);
  expect(git("grep", "-h", "word-budget", "--", "*.md").split("\n")).toEqual([
    "[word-budget]: # (11)",
    "[word-budget]: # (22)",
  ]);
  expect(check(base)).toEqual({ status: 0, problems: [] });
});

it("merges two branches that each add a sentence to a different section of one document", async () => {
  const sections = (first, second) => `${first}\n## Next\n\n${second}`;
  const text = (words) => `${"word ".repeat(words).trim()}\n\n[word-budget]: # (${words + 2})\n`;
  await commit({ "a.md": sections(doc(10, 10), text(5)) });
  const base = git("rev-parse", "HEAD");
  for (const [branch, words] of [
    ["one", [13, 5]],
    ["two", [10, 9]],
  ]) {
    git("checkout", "-qb", branch, base);
    await commit({ "a.md": sections(doc(words[0], words[0]), text(words[1])) });
  }
  git("merge", "--no-ff", "-qm", "merge", "one");
  expect(check(base)).toEqual({ status: 0, problems: [] });
  // Room in one section is none in another, and a section has its own line.
  await write("a.md", sections(doc(9, 13), text(9).replace("11", "10")));
  await write(
    "b.md",
    `${doc(12).trimEnd()}\n\n## Next\n\n\`\`\`\n# code\n\`\`\`\n\n[word-budget]: # (20)\n`,
  );
  expect(check(base)).toEqual({
    status: 1,
    problems: [
      "a.md:11: 11 words, budget 10",
      "b.md:1: this section needs its own last line, [word-budget]: # (12)",
    ],
  });
});

it("names a document over its budget, one that lost it and one whose line is malformed", async () => {
  const base = git("rev-parse", "HEAD");
  await write("a.md", doc(11, 10));
  await write("b.md", doc(20));
  await write("free.md", `${doc(30)}\n[word-budget]: # 30\n`);
  const lost =
    "lost the word budget it had on the base commit; restore its [word-budget]: # (<words>)";
  expect(check(base)).toEqual({
    status: 1,
    problems: [
      "a.md:5: 11 words, budget 10",
      "free.md:5: a budget line reads [word-budget]: # (<words>)",
      `b.md: ${lost}`,
    ],
  });
  // A rename keeps the obligation; a deleted document has none.
  git("checkout", "-q", "--", ".");
  await rename(path.join(directory, "b.md"), path.join(directory, "c.md"));
  await rm(path.join(directory, "a.md"));
  await commit({ "c.md": doc(20) });
  expect(check(base)).toEqual({ status: 1, problems: [`c.md: ${lost}`] });
});
