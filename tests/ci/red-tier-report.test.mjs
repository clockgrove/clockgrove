import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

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
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "issue" && args[1] === "list") process.stdout.write(process.env.FAKE_GH_OPEN ?? "");
`;
  writeFileSync(path.join(dir, "gh"), fake);
  chmodSync(path.join(dir, "gh"), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args, open = "") {
  rmSync(log, { force: true });
  const PATH = `${dir}${path.delimiter}${process.env.PATH}`;
  const env = { ...process.env, ...ENV, PATH, FAKE_GH_OPEN: open };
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
