import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { formatEvidence } from "../../scripts/ci/red-tier-report.mjs";
import { readEvidence } from "../../scripts/ci/tier1-evidence.mjs";

// Issue 726: a red tier opens one P0 issue, or comments on the open one.
const script = fileURLToPath(new URL("../../scripts/ci/red-tier-report.mjs", import.meta.url));
const ENV = { GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "abc123", RUN_URL: "https://run/1" };
let dir;
let log;

// A recording stand-in for gh, because the sandbox cannot reach GitHub; the real issue is the
// maintainer check.
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "red-tier-report-"));
  log = path.join(dir, "calls.jsonl");
  const fake = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--body-file")) args.push(require("node:fs").readFileSync(0, "utf8"));
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + String.fromCharCode(10));
if (args[0] === "issue" && args[1] === "list") process.stdout.write(process.env.FAKE_GH_OPEN ?? "");
if (args[0] === "issue" && args[1] === "create") process.stdout.write("https://github.com/o/r/issues/42");
if (args[0] === "api") process.stdout.write(JSON.stringify(args.some((arg) => arg.includes("/workflows/")) ? [
  { id: 999, run_number: 9, head_sha: "future" },
  { id: 103, run_number: 3, head_sha: "green123", run_attempt: 2 },
  { id: 101, run_number: 1, head_sha: "old" }
] : { run_number: 4, run_attempt: 3 }));
if (args[0] === "run" && args[1] === "download") {
  // As gh does for patterns: each artifact in a directory of its own name, and an error for none.
  const fs = require("node:fs");
  const from = process.env.FAKE_GH_EVIDENCE + "/" + args[2];
  const patterns = args.filter((_, index) => args[index - 1] === "--pattern");
  const names = fs.readdirSync(from).filter((name) => patterns.some((pattern) => require("node:path").matchesGlob(name, pattern)));
  if (!names.length) process.exit(1);
  for (const name of names) fs.cpSync(from + "/" + name, args[args.indexOf("--dir") + 1] + "/" + name, { recursive: true });
}
`;
  writeFileSync(path.join(dir, "gh"), fake);
  chmodSync(path.join(dir, "gh"), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args, open = "", evidence = false) {
  rmSync(log, { force: true });
  const PATH = `${dir}${path.delimiter}${process.env.PATH}`;
  const env = {
    ...process.env,
    ...ENV,
    PATH,
    FAKE_GH_OPEN: open,
    GITHUB_RUN_ID: evidence ? "104" : "",
    GITHUB_RUN_ATTEMPT: evidence ? "3" : "",
    FAKE_GH_EVIDENCE: path.join(dir, "artifacts"),
  };
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : [];
  return { status: result.status, stdout: result.stdout, calls };
}

it("opens a labelled P0 issue when none is open and comments on the open one otherwise", () => {
  const list = ["issue", "list", "--repo", "o/r", "--state", "open", "--label", "tier1-red"];
  const query = [...list, "--json", "number", "--jq", ".[0].number // empty"];
  expect(run(["--tier", "1"])).toEqual({
    status: 0,
    stdout: "opened a P0 issue\n",
    calls: [
      query,
      ["label", "create", "tier1-red", "--repo", "o/r", "--color", "B60205", "--force"],
      ["issue", "create", "--repo", "o/r", "--label", "tier1-red", "--label", "P0"].concat(
        ["--title", "Tier 1 tests failed on main", "--body-file", "-"],
        "Tier 1 (pnpm run test:tier1) failed on abc123: https://run/1. Fix it before merging more work.",
      ),
    ],
  });
  const comment = ["issue", "comment", "41", "--repo", "o/r", "--body-file", "-"];
  const again = "Tier 1 failed again on abc123: https://run/1";
  const commented = {
    status: 0,
    stdout: "commented on #41\n",
    calls: [query, [...comment, again]],
  };
  expect(run(["--tier", "1"], "41\n")).toEqual(commented);
});

it("refuses a tier other than 0, 1 or 2 without calling gh", () => {
  expect(run(["--tier", "3"])).toEqual({ status: 1, stdout: "", calls: [] });
});

// Issue 1142: runtime.yml's red run of every tier 0 runtime file opens its own P0 issue.
it("opens the tier 0 P0 issue under its own label for the post-merge runtime run", () => {
  const { calls } = run(["--tier", "0"]);
  expect(calls.at(-1)).toEqual(
    ["issue", "create", "--repo", "o/r", "--label", "tier0-red", "--label", "P0"].concat(
      ["--title", "Tier 0 tests failed on main", "--body-file", "-"],
      "Tier 0 (every tier 0 test:runtime file, after merge) failed on abc123: https://run/1. Fix it before merging more work.",
    ),
  );
});

it("formats runner JSON failures, exact prior test outcomes and both observed version sets", () => {
  const report = {
    testResults: [
      {
        name: "apps/runtime/test/a.test.ts",
        assertionResults: [
          {
            fullName: "world writes",
            status: "failed",
            failureMessages: ["\nAssertionError: expected 2 to be 1\n  at test.ts:3"],
          },
          {
            fullName: "world missing",
            status: "failed",
            failureMessages: ["Error: disconnected\nstack"],
          },
          { fullName: "world skipped", status: "failed", failureMessages: ["Error: timeout"] },
          { fullName: "world succeeds", status: "passed", failureMessages: [] },
        ],
      },
    ],
  };
  expect(
    formatEvidence({
      report,
      previous: {
        testResults: [
          {
            name: "apps/runtime/test/a.test.ts",
            assertionResults: [
              { fullName: "world writes", status: "passed" },
              { fullName: "world skipped", status: "pending" },
            ],
          },
        ],
      },
      previousSha: "green123",
      versions: { node: "v24.21.0", pnpm: "12.9.1", postgresql: "18.7", pgvector: "0.8.6" },
      previousVersions: { node: "v24.21.0", pnpm: "12.9.1", postgresql: "18.6", pgvector: "0.8.6" },
    }),
  ).toBe(
    [
      "### Failed tests",
      "Last green tier 1 on main: `green123`.",
      "- `apps/runtime/test/a.test.ts` — `world writes`: `AssertionError: expected 2 to be 1`. Last green: passed at `green123`.",
      "- `apps/runtime/test/a.test.ts` — `world missing`: `Error: disconnected`. Last green: unknown (not recorded as passed) at `green123`.",
      "- `apps/runtime/test/a.test.ts` — `world skipped`: `Error: timeout`. Last green: unknown (not recorded as passed) at `green123`.",
      "",
      "### Toolchain",
      "- node: `v24.21.0`; last green: `v24.21.0` (unchanged).",
      "- pnpm: `12.9.1`; last green: `12.9.1` (unchanged).",
      "- postgresql: `18.7`; last green: `18.6` **CHANGED**.",
      "- pgvector: `0.8.6`; last green: `0.8.6` (unchanged).",
    ].join("\n"),
  );
});

it("preserves file errors and explicitly unknown missing runner and version evidence", () => {
  expect(
    formatEvidence({
      report: {
        testResults: [
          { name: "test/a.ts", status: "failed", message: "Error: import failed\nat a.ts" },
        ],
      },
    }),
  ).toBe(
    [
      "### Failed tests",
      "Last green tier 1 on main: unknown.",
      "- `test/a.ts` — file error: `Error: import failed`. Last green: unknown (no test result).",
      "",
      "### Toolchain",
      ...["node", "pnpm", "postgresql", "pgvector"].map(
        (key) => `- ${key}: unknown; last green: unknown (comparison unknown).`,
      ),
    ].join("\n"),
  );
  expect(formatEvidence({})).toContain(
    "No failing test assertion was recorded in the available runner JSON; test failures are unknown.",
  );
});

it("reads all artifact runner reports and normalizes paths against the producing checkout", () => {
  mkdirSync(path.join(dir, "packages", "kernel"), { recursive: true });
  writeFileSync(
    path.join(dir, "versions.json"),
    JSON.stringify({ root: "/runner/work/repo", versions: { node: "v24.21.0" } }),
  );
  writeFileSync(
    path.join(dir, "runtime.json"),
    JSON.stringify({
      testResults: [{ name: "/runner/work/repo/apps/runtime/test/a.ts", assertionResults: [] }],
    }),
  );
  writeFileSync(
    path.join(dir, "packages/kernel/runner.json"),
    JSON.stringify({
      testResults: [{ name: "/runner/work/repo/packages/kernel/test/b.ts", assertionResults: [] }],
    }),
  );
  expect(readEvidence(dir)).toEqual({
    versions: { node: "v24.21.0" },
    report: {
      testResults: [
        { name: "packages/kernel/test/b.ts", assertionResults: [] },
        { name: "apps/runtime/test/a.ts", assertionResults: [] },
      ],
    },
  });
});

it("fake-only CLI wiring downloads the last earlier green artifact and includes details in issues and follow-ups", () => {
  for (const id of ["104", "103"]) {
    const artifact = path.join(dir, "artifacts", id, `tier1-evidence-${id === "104" ? 3 : 2}`);
    mkdirSync(artifact, { recursive: true });
    writeFileSync(path.join(artifact, "partial.json"), '{"testResults":[');
    writeFileSync(
      path.join(artifact, "versions.json"),
      JSON.stringify({ root: "/repo", versions: { postgresql: id === "104" ? "18.7" : "18.6" } }),
    );
    writeFileSync(
      path.join(artifact, "runner.json"),
      JSON.stringify({
        testResults: [
          {
            name: "/repo/test/a.ts",
            assertionResults: [
              {
                fullName: "writes",
                status: id === "104" ? "failed" : "passed",
                failureMessages: ["AssertionError: expected 1"],
              },
            ],
          },
        ],
      }),
    );
  }
  for (const open of ["", "41"]) {
    const result = run(["--tier", "1"], open, true);
    expect(result.status).toBe(0);
    expect(result.calls.filter((call) => call[0] === "run").map((call) => call[2])).toEqual([
      "104",
      "103",
    ]);
    const write = result.calls.find(
      (call) => call[0] === "issue" && ["create", "comment"].includes(call[1]),
    );
    expect(write.at(-1)).toContain(
      "- `test/a.ts` — `writes`: `AssertionError: expected 1`. Last green: passed at `green123`.",
    );
    expect(write.at(-1)).toContain("- postgresql: `18.7`; last green: `18.6` **CHANGED**.");
    expect(write.at(-1)).toContain(
      "Evidence unavailable: current run: tier1-evidence-3/partial.json is unreadable or incomplete JSON.",
    );
    expect(write.at(-1)).toContain(
      "Evidence unavailable: last green run: tier1-evidence-2/partial.json is unreadable or incomplete JSON.",
    );
  }
});

it("keeps valid runner reports and versions when another JSON report is incomplete", () => {
  writeFileSync(
    path.join(dir, "versions.json"),
    JSON.stringify({ root: "/repo", versions: { node: "v24.21.0" } }),
  );
  writeFileSync(
    path.join(dir, "good.json"),
    JSON.stringify({ testResults: [{ name: "/repo/test/good.ts", assertionResults: [] }] }),
  );
  writeFileSync(path.join(dir, "partial.json"), '{"testResults":[');
  expect(readEvidence(dir)).toEqual({
    versions: { node: "v24.21.0" },
    report: { testResults: [{ name: "test/good.ts", assertionResults: [] }] },
    unavailable: ["partial.json is unreadable or incomplete JSON"],
  });
});

it("consumes actual Vitest JSON rather than runner log text", () => {
  const vitest = fileURLToPath(new URL("../../node_modules/vitest/vitest.mjs", import.meta.url));
  const api = fileURLToPath(new URL("../../node_modules/vitest/dist/index.js", import.meta.url));
  writeFileSync(
    path.join(dir, "producer.config.mjs"),
    'export default { test: { include: ["producer.test.mjs"], testTimeout: 30000, hookTimeout: 30000, expect: { poll: { timeout: 30000 } } } };',
  );
  writeFileSync(
    path.join(dir, "producer.test.mjs"),
    `import { test, expect } from ${JSON.stringify(api)}; test("fails visibly", () => expect(2).toBe(1));`,
  );
  const result = spawnSync(
    process.execPath,
    [
      vitest,
      "run",
      "--root",
      dir,
      "--config",
      path.join(dir, "producer.config.mjs"),
      "--reporter=json",
      "--outputFile",
      path.join(dir, "runner.json"),
    ],
    { encoding: "utf8", timeout: 30000 },
  );
  expect(result.status).toBe(1);
  const raw = JSON.parse(readFileSync(path.join(dir, "runner.json"), "utf8"));
  expect(raw.testResults[0].assertionResults[0].fullName).toBe("fails visibly");
  writeFileSync(path.join(dir, "versions.json"), JSON.stringify({ root: dir, versions: {} }));
  const evidence = readEvidence(dir);
  expect(formatEvidence(evidence)).toContain(
    "- `producer.test.mjs` — `fails visibly`: `AssertionError: expected 2 to be 1 // Object.is equality`. Last green: unknown (not recorded as passed).",
  );
});

it("fake-only CLI bounds oversized diagnostics and publishes every failure across sized issue and follow-up bodies", () => {
  const artifact = path.join(dir, "artifacts", "104", "tier1-evidence-3");
  mkdirSync(artifact, { recursive: true });
  const failures = Array.from({ length: 130 }, (_, index) => ({
    fullName: `failure-${index}-🌲`,
    status: "failed",
    failureMessages: ["Error: " + "🌲".repeat(index === 0 ? 140000 : 2000)],
  }));
  writeFileSync(
    path.join(artifact, "runner.json"),
    JSON.stringify({ testResults: [{ name: "test/oversized.ts", assertionResults: failures }] }),
  );
  for (const open of ["", "41"]) {
    const result = run(["--tier", "1"], open, true);
    expect(result.status).toBe(0);
    const writes = result.calls.filter(
      (call) => call[0] === "issue" && ["create", "comment"].includes(call[1]),
    );
    expect(writes.length).toBeGreaterThan(1);
    for (const call of writes) {
      expect(call.slice(-3, -1)).toEqual(["--body-file", "-"]);
      expect(Buffer.byteLength(call.at(-1))).toBeLessThanOrEqual(60000);
      if (call[1] === "comment") expect(call[2]).toBe(open || "https://github.com/o/r/issues/42");
    }
    const published = writes.map((call) => call.at(-1)).join("\n");
    for (const failure of failures)
      expect(published).toContain("`test/oversized.ts` — `" + failure.fullName + "`");
    expect(published.match(/… \[truncated\]/gu)).toHaveLength(failures.length);
  }
});

it("fake-only CLI selects exact run attempts and leaves missing green-attempt evidence unknown", () => {
  for (const [id, attempt, status] of [
    [104, 1, "passed"],
    [104, 3, "failed"],
    [104, 30, "passed"],
    [103, 1, "failed"],
    [103, 2, "passed"],
  ]) {
    const artifact = path.join(dir, "artifacts", String(id), `tier1-evidence-${attempt}`);
    mkdirSync(artifact, { recursive: true });
    writeFileSync(
      path.join(artifact, "runner.json"),
      JSON.stringify({
        testResults: [
          {
            name: "test/attempt.ts",
            assertionResults: [{ fullName: "rerun", status, failureMessages: ["Error: rerun"] }],
          },
        ],
      }),
    );
  }
  for (const missing of [false, true]) {
    if (missing)
      rmSync(path.join(dir, "artifacts", "103", "tier1-evidence-2"), { recursive: true });
    const result = run(["--tier", "1"], "41", true);
    expect(result.status).toBe(0);
    expect(
      result.calls
        .filter((call) => call[0] === "run")
        .map((call) => call.filter((_, index) => call[index - 1] === "--pattern")),
    ).toEqual([
      ["tier1-evidence-3", "tier1-evidence-3-*"],
      ["tier1-evidence-2", "tier1-evidence-2-*"],
    ]);
    expect(
      result.calls.find((call) => call[0] === "api" && call.includes("--jq")).at(-1),
    ).toContain("run_attempt");
    const body = result.calls.find((call) => call[1] === "comment").at(-1);
    expect(body).toContain(
      missing
        ? "Last green: unknown (not recorded as passed) at `green123`."
        : "Last green: passed at `green123`.",
    );
    if (missing) expect(body).toContain("last green run artifact or lookup unavailable");
  }
});

it("reports every share's failures once and names a share stopped before its results or lost", () => {
  const share = (index, file) => {
    const artifact = path.join(dir, "artifacts", "104", `tier1-evidence-3-${index}`);
    mkdirSync(artifact, { recursive: true });
    const versions = { root: "/repo", versions: {}, share: { index, count: 4 } };
    writeFileSync(path.join(artifact, "versions.json"), JSON.stringify(versions));
    if (!file) return;
    const failed = { fullName: "runs", status: "failed", failureMessages: ["Error: broke"] };
    const testResults = [{ name: `/repo/${file}`, assertionResults: [failed] }];
    writeFileSync(path.join(artifact, "runtime.json"), JSON.stringify({ testResults }));
  };
  share(1, "test/a.ts");
  share(2, "test/b.ts");
  share(3);
  const { status, calls } = run(["--tier", "1"], "41", true);
  expect(status).toBe(0);
  const comments = calls.filter((call) => call[1] === "comment");
  expect(comments).toHaveLength(1);
  const body = comments[0].at(-1);
  expect(body).toContain("- `test/a.ts` — `runs`: `Error: broke`.");
  expect(body).toContain("- `test/b.ts` — `runs`: `Error: broke`.");
  expect(body).toContain(
    "Evidence unavailable: current run: share 3 of 4 left no runtime results.",
  );
  expect(body).toContain("Evidence unavailable: current run: share 4 of 4 left no evidence.");
});
