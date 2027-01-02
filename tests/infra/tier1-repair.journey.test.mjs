// test-tier: 1 (30s)
// test-seconds: 8
// test-claim: A failed main journey traces through Git and Vitest to one Pendulum repair and closes only after automatic verification.
// test-reason: Installs a small package and replays its tests at several commits.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { ready, reconcile } from "../../scripts/ci/tier1-repair.mjs";
import { diagnose, failedTests, history, replay, trace } from "../../scripts/ci/tier1-trace.mjs";

it("traces recorded runs, alerts Pendulum, retries survivors and closes on green", () => {
  const root = mkdtempSync(path.join(tmpdir(), "recorded-main-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const file = "apps/runtime/test/lantern.postgres.test.ts";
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
      comments = [],
      updates = [],
      references = [];
    const fixes = new Map();
    const workflow = (name) =>
      parse(
        readFileSync(
          path.resolve(import.meta.dirname, `../../.github/workflows/${name}.yml`),
          "utf8",
        ),
      );
    // Pendulum's red branch route trusts the Actions job token for alert writes.
    const writers = Object.values(workflow("qualification").jobs).flatMap((job) =>
      job.steps
        .filter((step) => step.run === "node scripts/ci/nightly-tier1.mjs report")
        .map((step) => ({ permission: job.permissions?.issues, token: step.env?.GH_TOKEN })),
    );
    expect(writers).toHaveLength(1);
    expect(writers[0].permission).toBe("write");
    const actor = writers[0].token === "${{ github.token }}" ? "github-actions[bot]" : undefined;
    const labels = workflow("pendulum").env.PENDULUM_RED_FIX_LABELS.split(/,\s*/u);
    function expectRepairable(alert, editor) {
      expect(alert).toMatchObject({
        type: "Bug",
        labels: ["P0", "tier1-red"],
        state: "open",
        author: "github-actions[bot]",
        editor,
      });
      expect(alert.assignees ?? []).toEqual([]);
      expect(labels.filter((label) => alert.labels.includes(label))).toEqual(["tier1-red"]);
      expect(
        references.findLast((event) => event.event === "labeled" && event.label === "tier1-red")
          ?.actor,
      ).toBe("github-actions[bot]");
      expect(alert.body).toContain(file);
    }
    const github = {
      timeline: () => references,
      alert: () => issues.find((issue) => issue.state === "open"),
      read: (id) => fixes.get(id),
      context: (id) => (id === 41 ? { body: "Closes #39" } : undefined),
      create: (issue) => {
        for (const label of issue.labels) references.push({ event: "labeled", label, actor });
        return issues.push({
          ...issue,
          number: issues.length + 1,
          state: "open",
          author: actor,
          editor: null,
        });
      },
      comment: (id, body) => comments.push([id, body]),
      update: (id, fields) => {
        updates.push(fields);
        Object.assign(issues[id - 1], fields);
        if ("body" in fields) issues[id - 1].editor = actor;
        if (fields.state === "open")
          references.push({ event: "reopened", actor, created_at: "2026-12-29T11:00:00Z" });
      },
    };
    const scheduled = {
      sha,
      url: "runs/51",
      attempt: 1,
      result: "failure",
      tests: [failure, { ...failure, name: "other" }, mixed],
    };
    reconcile(scheduled, github);
    expect(issues).toHaveLength(1);
    const [alert] = issues;
    expectRepairable(alert, null);
    expect(alert.body).toContain(name);
    expect(alert.body).toContain(`Merge ${merge}`);
    expect(alert.body).toContain("https://github.com/clockgrove/clockgrove/pull/41");
    expect(alert.body).toContain("https://github.com/clockgrove/clockgrove/issues/39");
    expect(alert.body).toContain("other");
    expect(alert.body).toContain("1/3 failed");
    expect(alert.body).not.toMatch(/likely (intentional|fault)/iu);
    const first = alert.body;
    const dispatched = {
      ...scheduled,
      url: "runs/52",
      tests: [{ ...failure, issue: undefined }, mixed],
    };
    reconcile(dispatched, github);
    expect(issues).toHaveLength(1);
    expect(comments).toContainEqual([1, first]);
    expectRepairable(alert, "github-actions[bot]");
    expect(alert.body).toContain("runs/52");
    expect(alert.body).toContain("https://github.com/clockgrove/clockgrove/issues/39");
    const completed = { state: "closed", state_reason: "completed" };
    // Recorded Pendulum references. Only the Objective naming this alert covers it.
    function recordFix(number, alerts, hour = 10) {
      fixes.set(number, {
        created_at: `2026-12-29T${hour}:00:00Z`,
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
    recordFix(41, "1,3");
    expect(ready(alert, github)).toBe(true);
    const verification = alert.body;
    reconcile({ ...dispatched, tests: [mixed], url: "runs/53", verification }, github);
    expect(issues).toHaveLength(1);
    expect(updates.slice(-3)).toEqual([
      { body: alert.body },
      { state: "closed", state_reason: "not_planned" },
      { state: "open", state_reason: "reopened" },
    ]);
    expectRepairable(alert, "github-actions[bot]");
    expect(references.at(-1)).toMatchObject({ event: "reopened", actor: "github-actions[bot]" });
    expect(alert.body).toContain("clock");
    expect(alert.body).not.toContain("lantern light");
    expect(ready(alert, github)).toBe(false);
    recordFix(41, "1,3");
    expect(ready(alert, github)).toBe(false);
    recordFix(42, "1", 12);
    expect(ready(alert, github)).toBe(true);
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
    expect(alert.state_reason).toBe("completed");
    expect(issues[0].state).toBe("closed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
