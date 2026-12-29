// test-tier: 0
// test-seconds: 8
// test-claim: A failed main journey traces through Git and Vitest to independent repairs and closes only after automatic verification.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ready, reconcile } from "../../scripts/ci/tier1-repair.mjs";
import { diagnose, failedTests, history, replay, trace } from "../../scripts/ci/tier1-trace.mjs";

it("traces recorded runs, launches repairs together, retries survivors and closes on green", () => {
  const root = mkdtempSync(path.join(tmpdir(), "recorded-main-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const file = "apps/runtime/test/lantern.test.mjs";
  const name = "guest > sees lantern light";
  const vitest = path.resolve(import.meta.dirname, "../../node_modules/vitest");
  try {
    git("init", "-q");
    git("config", "user.name", "Recorded");
    git("config", "user.email", "fixture@example.org");
    mkdirSync(path.join(root, "apps/runtime/test"), { recursive: true });
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        private: true,
        scripts: { "test:runtime": `node "${vitest}/vitest.mjs" run` },
      }),
    );
    writeFileSync(path.join(root, "apps/runtime/package.json"), "{}");
    execFileSync("pnpm", ["install", "--lockfile-only", "--offline"], { cwd: root });
    const commit = (subject, actual) => {
      writeFileSync(
        path.join(root, file),
        `import {describe,it,expect} from "${vitest}/dist/index.js";
 describe("guest",()=>it("sees lantern light",()=>expect(${actual}).toBe(true)));`,
      );
      git("add", ".");
      git("commit", "-qm", subject);
      return git("rev-parse", "HEAD");
    };
    const green = commit("First light", true);
    const merge = commit("Darkness (#41)\n\nCloses #39", false);
    git("commit", "--allow-empty", "-qm", "Unrelated (#42)");
    const sha = git("rev-parse", "HEAD");
    const tests = failedTests([
      {
        files: [
          { file, result: "failed", failures: [name] },
          { file: "good", result: "passed" },
        ],
      },
    ]);
    const [failure] = trace(tests, history(sha, [green], root), root);
    expect(failure).toMatchObject({
      name,
      merge,
      pr: 41,
      issue: 39,
      detail: `Passed on ${green}, failed on ${merge}.`,
    });
    const mixed = diagnose({ file, name: "clock" }, [green, sha], () => "passed");
    expect(mixed.detail).toBe(`Intermittent on ${sha} — 1/3 failed.`);
    const issues = [],
      comments = [];
    const references = [],
      fixes = new Map();
    const github = {
      timeline: () => references,
      alert: () => issues[0],
      read: (id) => fixes.get(id) ?? issues[id - 1],
      context: (id) =>
        id === 39
          ? {
              body: "## Acceptance\n1. Keep the key.\n2. Turn off the lantern light.\n## Context\nMore",
            }
          : undefined,
      create: (issue) => issues.push({ ...issue, number: issues.length + 1, state: "open" }),
      comment: (id, body) => comments.push([id, body]),
      update: (id, fields) => Object.assign(issues[id - 1], fields),
    };
    const scheduled = {
      sha,
      url: "runs/51",
      attempt: 1,
      result: "failure",
      tests: [failure, { ...failure, name: "other" }, mixed],
    };
    reconcile(scheduled, github);
    expect(issues.map((issue) => issue.labels)).toEqual([
      ["P0", "tier1-red"],
      ["P0", "tier1-repair"],
      ["P0", "tier1-repair"],
    ]);
    expect(issues.map((issue) => issue.type)).toEqual(["Bug", "Bug", "Bug"]);
    expect(issues[1].body).toContain(`Merge #41 ${merge}`);
    expect(issues[1].body).toContain(
      "Likely intentional behaviour change. Check acceptance #39 — 2. Turn off the lantern light.",
    );
    expect(issues[1].body).toContain("other");
    expect(issues[2].body).toContain("1/3 failed");
    const dispatched = { ...scheduled, url: "runs/52", tests: [mixed] };
    reconcile(dispatched, github);
    expect(issues).toHaveLength(3);
    expect(comments).toContainEqual([1, `Tier 1 failure on ${sha} — runs/52 (attempt 1)`]);
    const completed = { state: "closed", state_reason: "completed" };
    // Recorded Pendulum references. A later comment about #3 does not cover it.
    function recordFix(number, alerts) {
      fixes.set(number, {
        labels: [{ name: "pendulum:objective" }],
        body: `<!-- pendulum:red-fix {"alerts":[${alerts}]} -->\n## Goal`,
        ...completed,
      });
      references.push({
        event: "cross-referenced",
        source: {
          issue: {
            number,
            url: `https://api.github.com/repos/clockgrove/clockgrove/issues/${number}`,
          },
        },
      });
    }
    recordFix(40, "20,30");
    expect(ready(issues[0], github)).toBe(false);
    recordFix(41, "2,3");
    expect(ready(issues[0], github)).toBe(true);
    const verification = issues[0].body;
    reconcile({ ...dispatched, url: "runs/53", verification }, github);
    expect(issues).toHaveLength(4);
    expect(issues.slice(1, 3).map((issue) => issue.state)).toEqual(["closed", "closed"]);
    expect(issues[3].labels).toEqual(["P0", "tier1-repair"]);
    expect(issues[3].body).toContain("clock");
    expect(issues[3].body).not.toContain("lantern light");
    expect(ready(issues[0], github)).toBe(false);
    recordFix(42, "4");
    const repaired = commit("Repair (#43)\n\nCloses #42", true);
    expect(replay(root, { file, name })).toBe("passed");
    const passed = {
      sha: repaired,
      result: "success",
      url: "runs/54",
      attempt: 1,
      verification,
    };
    reconcile(passed, github);
    expect(issues[0].state).toBe("open");
    reconcile({ ...passed, verification: issues[0].body }, github);
    expect(issues[3].state).toBe("closed");
    expect(issues[0].state).toBe("closed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
