// Run in a read-only job. Never execute historical code in the issue writer.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TEST_FILE, tierEntry, tierListDirectory } from "../test-tiers.mjs";
import { tier1Commands } from "./change-checks.mjs";

export function failedTests(artifacts) {
  const failures = new Map();
  for (const { files } of artifacts)
    for (const { file, result, failures: names } of files) {
      if (result !== "failed") continue;
      for (const name of names?.length ? names : [null])
        failures.set(JSON.stringify([file, name]), { file, name });
    }
  return [...failures.values()];
}

// Run the file as Quality does, retaining suite ancestry. A missing, skipped or
// renamed test, or a provisioning failure, cannot establish a passing boundary.
export function replay(cwd, { file, name }) {
  const absolute = path.resolve(cwd, file);
  if (!absolute.startsWith(cwd + path.sep) || !TEST_FILE.test(file) || !existsSync(absolute))
    return;
  const holder = tierListDirectory(absolute, cwd);
  if (!holder) return;
  const list = path.relative(cwd, holder);
  const [[, command]] = tier1Commands(list === "apps/runtime" ? "runtime" : "tests", {
    [list]: [file],
  });
  const directory = mkdtempSync(path.join(tmpdir(), "replay-"));
  const output = path.join(directory, "report.json");
  try {
    const result = spawnSync(
      command[0],
      [...command.slice(1), "--reporter=json", "--outputFile=" + output],
      { cwd, stdio: "inherit" },
    );
    if (!existsSync(output) || result.signal) return;
    const report = JSON.parse(readFileSync(output, "utf8")).testResults.find(
      (row) => row.name === absolute,
    );
    if (!report) return;
    if (!name)
      return report.status === "failed" &&
        !report.assertionResults.some((row) => row.status === "failed")
        ? "failed"
        : report.status === "passed"
          ? "passed"
          : undefined;
    return report.assertionResults.find(
      (row) => [...row.ancestorTitles, row.title].join(" > ") === name,
    )?.status;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// The original run is the first sample. Repeat both sides of the suspected
// transition so a single lucky pass cannot assign a flaky test to a merge.
export function diagnose(test, revisions, run) {
  const samples = new Map([[revisions.at(-1), ["failed"]]]);
  const unknown = { ...test, detail: "Unresolved — no confirmed passing boundary." };
  function observe(index, count) {
    const sha = revisions[index];
    const results = samples.get(sha) ?? [];
    samples.set(sha, results);
    while (results.length < count) {
      const result = run(sha, test);
      if (!["passed", "failed"].includes(result)) return;
      results.push(result);
    }
    const failed = results.filter((value) => value === "failed").length;
    if (failed && failed !== results.length)
      return { ...test, detail: `Intermittent on ${sha} — ${failed}/${results.length} failed.` };
    return failed ? "failed" : "passed";
  }
  let left = 0,
    right = revisions.length - 1;
  const head = observe(right, 3);
  if (head !== "failed") return head ?? unknown;
  if (!right) return unknown;
  while (right - left > 1) {
    const mid = Math.floor((left + right) / 2);
    const result = observe(mid, 1);
    if (result === "passed") left = mid;
    else if (result === "failed") right = mid;
    else return unknown;
  }
  const before = observe(left, 3);
  if (before !== "passed") return typeof before === "object" ? before : unknown;
  const after = observe(right, 3);
  if (after !== "failed") return after ?? unknown;
  return {
    ...test,
    merge: revisions[right],
    detail: `Passed on ${revisions[left]}, failed on ${revisions[right]}.`,
  };
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
export function trace(tests, revisions, repository = process.cwd()) {
  const directory = mkdtempSync(path.join(tmpdir(), "tier1-history-"));
  const checkout = path.join(directory, "source");
  let current;
  function run(sha, test) {
    if (current !== sha) {
      if (!existsSync(checkout)) git(repository, "worktree", "add", "--detach", checkout, sha);
      else git(repository, "-C", checkout, "checkout", "--detach", sha);
      current = undefined;
      execFileSync("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], {
        cwd: checkout,
        stdio: "inherit",
      });
      current = sha;
    }
    return replay(checkout, test);
  }
  try {
    return tests.map((test) => {
      try {
        const result = diagnose(test, revisions, run);
        if (result.merge) {
          const message = git(repository, "show", "-s", "--format=%B", result.merge);
          result.pr =
            Number(message.split("\n")[0].match(/(?:\(#|Merge pull request #)(\d+)/u)?.[1]) ||
            undefined;
          result.issue =
            Number(message.match(/(?:closes|fixes|resolves)\s+#(\d+)/iu)?.[1]) || undefined;
          result.claim = tierEntry(path.resolve(repository, test.file))?.claim;
        }
        return result;
      } catch (error) {
        console.error(error.message);
        return { ...test, detail: "Replay unavailable. Inspect run logs." };
      }
    });
  } finally {
    if (existsSync(checkout)) git(repository, "worktree", "remove", "--force", checkout);
    rmSync(directory, { recursive: true, force: true });
  }
}

export function history(sha, candidates, repository = process.cwd()) {
  assert.match(sha, /^[a-f0-9]{40}$/u);
  const commits = git(repository, "rev-list", "--first-parent", sha).split("\n");
  for (const candidate of candidates) {
    const index = commits.indexOf(candidate);
    if (index >= 0) return commits.slice(0, index + 1).reverse();
  }
  return [sha];
}
