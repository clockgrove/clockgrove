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
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + String.fromCharCode(10));
if (args[0] === "issue" && args[1] === "list") process.stdout.write(process.env.FAKE_GH_OPEN ?? "");
if (args[0] === "api") process.stdout.write(JSON.stringify(args.some((arg) => arg.includes("/workflows/")) ? [
  { id: 999, run_number: 9, head_sha: "future" },
  { id: 103, run_number: 3, head_sha: "green123" },
  { id: 101, run_number: 1, head_sha: "old" }
] : { run_number: 4 }));
if (args[0] === "run" && args[1] === "download") require("node:fs").cpSync(
  process.env.FAKE_GH_EVIDENCE + "/" + args[2], args[args.indexOf("--dir") + 1], { recursive: true });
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
        ["--title", "Tier 1 tests failed on main", "--body"],
        "Tier 1 (pnpm run test:tier1) failed on abc123: https://run/1. Fix it before merging more work.",
      ),
    ],
  });
  const comment = ["issue", "comment", "41", "--repo", "o/r", "--body"];
  const again = "Tier 1 failed again on abc123: https://run/1";
  const commented = {
    status: 0,
    stdout: "commented on #41\n",
    calls: [query, [...comment, again]],
  };
  expect(run(["--tier", "1"], "41\n")).toEqual(commented);
});

it("refuses a tier other than 1 or 2 without calling gh", () => {
  expect(run(["--tier", "3"])).toEqual({ status: 1, stdout: "", calls: [] });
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
    const artifact = path.join(dir, "artifacts", id);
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
      "Evidence unavailable: current run: partial.json is unreadable or incomplete JSON.",
    );
    expect(write.at(-1)).toContain(
      "Evidence unavailable: last green run: partial.json is unreadable or incomplete JSON.",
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
