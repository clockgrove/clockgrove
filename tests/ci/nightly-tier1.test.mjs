// test-tier: 0
// test-seconds: 5
// test-claim: At publication only a complete tier 1 pass on a strict main descendant suppresses a failure.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const failed = "a".repeat(40);
const candidate = "b".repeat(40);
const tip = "c".repeat(40);
const repo = "clockgrove/clockgrove";

// Plant gh's projected answers, recording every mutation including label creation.
function report({
  tested = candidate,
  shares = 2,
  status = "ahead",
  open = false,
  late = false,
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "nightly-report-"));
  try {
    const answers = {
      "branches/main": { commit: { sha: tip } },
      [`compare/${failed}...${tip}?per_page=100&page=1`]: [candidate, tip],
      [`actions/workflows/qualification.yml/runs?branch=main&head_sha=${tip}&per_page=100&page=1`]:
        [
          {
            id: 73,
            run_number: 12,
            run_attempt: 2,
            display_title: "Qualification (only tier1)",
            repository: repo,
          },
        ],
      [`actions/workflows/qualification.yml/runs?branch=main&head_sha=${candidate}&per_page=100&page=1`]:
        [],
      "actions/runs/73/attempts/2/jobs?per_page=100": Array.from(
        { length: shares },
        (_, index) => ({
          name: `tier1 (${index + 1}/2) ${tested}`,
          conclusion: "success",
        }),
      ),
      [`compare/${failed}...${tested}`]: {
        status,
        merge_base_commit: { sha: status === "ahead" ? failed : "d".repeat(40) },
      },
      "issues?labels=tier1-red&state=open": open ? [{ number: 7, body: "red" }] : [],
      "issues/7/timeline?per_page=100&page=1": [
        {
          event: "cross-referenced",
          source: { issue: { number: 8, url: `https://api.github.com/repos/${repo}/issues/8` } },
        },
      ],
      "issues/8": {
        labels: [{ name: "pendulum:objective" }],
        state: "closed",
        state_reason: "completed",
        body: '<!-- pendulum:red-fix {"alerts":[7]} -->',
      },
    };
    writeFileSync(path.join(dir, "calls"), "");
    writeFileSync(path.join(dir, "unexpected"), "");
    writeFileSync(
      path.join(dir, "gh"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const [command, arg, method, endpoint] = process.argv.slice(2);
const root = process.env.RUNNER_TEMP + "/";
const answers = ${JSON.stringify(answers)};
if (command === "run") {
  fs.writeFileSync(root + "downloaded", "");
} else if (command === "label" || arg === "--method") {
  fs.appendFileSync(root + "calls", (command !== "label" ? method + " " + endpoint : "label") + "\\n");
  console.log(7);
} else {
  const key = arg.slice("repos/clockgrove/clockgrove/".length);
  if (!(key in answers)) fs.writeFileSync(root + "unexpected", key);
  const waiting = ${late} && !fs.existsSync(root + "downloaded");
  console.log(JSON.stringify(waiting && key.startsWith("actions/workflows/") ? [] : answers[key]));
}
`,
      { mode: 0o755 },
    );
    const stdout = execFileSync(process.execPath, ["scripts/ci/nightly-tier1.mjs", "report"], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      encoding: "utf8",
      env: {
        PATH: dir + path.delimiter + process.env.PATH,
        TMPDIR: dir,
        RUNNER_TEMP: dir,
        GITHUB_REPOSITORY: repo,
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: tip,
        TESTED_SHA: failed,
        GITHUB_RUN_NUMBER: "11",
        GITHUB_RUN_ID: "72",
        GITHUB_RUN_ATTEMPT: "1",
        RUN_URL: "https://run/72",
        RESULT: "failure",
        VERIFICATION: Buffer.from("red").toString("base64"),
      },
    });
    expect(readFileSync(path.join(dir, "unexpected"), "utf8")).toBe("");
    return { stdout, writes: readFileSync(path.join(dir, "calls"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("entry 1 leaves absent and verified open alerts untouched and names the passing run", () => {
  for (const open of [false, true]) {
    const { stdout, writes } = report({ open });
    expect(writes).toBe("");
    expect(stdout).toContain("run 73");
  }
});

it("entry 2 reports incomplete shares and a diverged tested commit", () => {
  for (const options of [{ shares: 1 }, { status: "diverged" }])
    expect(report(options).writes).toContain("POST repos/clockgrove/clockgrove/issues\n");
});

it("entry 3 reports a newer failure even when a later dispatch passed an older pin", () => {
  expect(report({ tested: "e".repeat(40), status: "behind" }).writes).toContain(
    "POST repos/clockgrove/clockgrove/issues\n",
  );
});

it("entry 4 sees a pass published during failure evidence collection", () => {
  const { stdout, writes } = report({ late: true });
  expect(writes).toBe("");
  expect(stdout).toContain("run 73");
});
