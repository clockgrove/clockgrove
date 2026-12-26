#!/usr/bin/env node
// tier1.yml's and runtime.yml's report jobs call this on a red run (docs/runbooks/testing.md,
// "Test tiers", issues 726 and 1142): it opens one P0 issue per red tier, or comments on the open one.
// Usage: node scripts/ci/red-tier-report.mjs --tier <0|1|2>; reads GITHUB_REPOSITORY, GITHUB_SHA, RUN_URL.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ARTIFACT, readEvidence, TIER0_ARTIFACT } from "./tier1-evidence.mjs";

const COMMANDS = {
  0: "every tier 0 test:runtime file, after merge",
  1: "pnpm run test:tier1",
  2: "the nightly Qualification run",
};
// The workflow whose runs upload a tier's evidence artifact, `<artifact>-<run_attempt>`, or one for
// each share, `<artifact>-<run_attempt>-<share>`.
const EVIDENCE = {
  0: { workflow: "runtime.yml", artifact: TIER0_ARTIFACT },
  1: { workflow: "tier1.yml", artifact: ARTIFACT },
};

function gh(args, input) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "inherit"],
  });
}

// Decisions for #1008: preview diagnostics at 1,024 characters and leave margin below GitHub's
// 65,536-character body limit by budgeting 60,000 UTF-8 bytes per publication.
const DIAGNOSTIC_LIMIT = 1024;
const BODY_LIMIT = 60000;
const diagnostic = (messages) => {
  const line = firstLine(messages);
  return line.length > DIAGNOSTIC_LIMIT ? `${line.slice(0, DIAGNOSTIC_LIMIT)}… [truncated]` : line;
};

function publicationBodies(body) {
  const bodies = [];
  let current = "";
  let bytes = 0;
  for (const line of body.split("\n")) {
    const separator = current ? "\n" : "";
    if (bytes + Buffer.byteLength(separator + line) > BODY_LIMIT && current) {
      bodies.push(current);
      current = "";
      bytes = 0;
    } else if (separator) {
      current += separator;
      bytes++;
    }
    // A single exceptionally long identity is continued without discarding characters.
    for (const character of line) {
      const size = Buffer.byteLength(character);
      if (bytes + size > BODY_LIMIT) {
        bodies.push(current);
        current = "";
        bytes = 0;
      }
      current += character;
      bytes += size;
    }
  }
  if (current) bodies.push(current);
  return bodies;
}

const code = (value) => `\`${String(value).replaceAll("`", "'").replaceAll("\n", " ")}\``;
const firstLine = (messages) =>
  messages
    ?.flatMap((message) => String(message).split(/\r?\n/u))
    .find((line) => line.trim())
    ?.trim() ?? "error unavailable in runner JSON";

/** Pure report owner: inputs are runner JSON, prior results, and the two observed version sets. */
export function formatEvidence({
  tier = 1,
  report,
  previous,
  versions = {},
  previousVersions = {},
  previousSha,
  unavailable = [],
}) {
  const lines = ["### Failed tests"];
  if (previousSha) lines.push(`Last green tier ${tier} on main: ${code(previousSha)}.`);
  else lines.push(`Last green tier ${tier} on main: unknown.`);
  const files = report?.testResults ?? [];
  let failures = 0;
  for (const file of files) {
    const failed = (file.assertionResults ?? []).filter((test) => test.status === "failed");
    for (const test of failed) {
      const name = test.fullName ?? [...(test.ancestorTitles ?? []), test.title].join(" ");
      const priorFile = previous?.testResults?.find((prior) => prior.name === file.name);
      const priorTests =
        priorFile?.assertionResults?.filter(
          (prior) =>
            (prior.fullName ?? [...(prior.ancestorTitles ?? []), prior.title].join(" ")) === name,
        ) ?? [];
      const status =
        priorTests.length && priorTests.every((prior) => prior.status === "passed")
          ? "passed"
          : priorTests.some((prior) => prior.status === "failed")
            ? "failed"
            : "unknown (not recorded as passed)";
      lines.push(
        `- ${code(file.name)} — ${code(name)}: ${code(diagnostic(test.failureMessages))}. Last green: ${status}${previousSha ? ` at ${code(previousSha)}` : ""}.`,
      );
      failures++;
    }
    if (!failed.length && file.status === "failed") {
      lines.push(
        `- ${code(file.name)} — file error: ${code(diagnostic([file.message ?? ""]))}. Last green: unknown (no test result).`,
      );
      failures++;
    }
  }
  if (!failures)
    lines.push(
      "No failing test assertion was recorded in the available runner JSON; test failures are unknown.",
    );
  lines.push("", "### Toolchain");
  for (const key of ["node", "pnpm", "postgresql", "pgvector"]) {
    const current = versions[key];
    const prior = previousVersions[key];
    lines.push(
      `- ${key}: ${current ? code(current) : "unknown"}; last green: ${prior ? code(prior) : "unknown"}${current && prior ? (current === prior ? " (unchanged)" : " **CHANGED**") : " (comparison unknown)"}.`,
    );
  }
  for (const reason of unavailable) lines.push(`Evidence unavailable: ${reason}.`);
  return lines.join("\n");
}

export function loadRunEvidence(repo, runId, runAttempt, { workflow, artifact } = EVIDENCE[1]) {
  const temporary = mkdtempSync(path.join(tmpdir(), `${artifact}-`));
  const evidence = { unavailable: [] };
  const download = (id, attempt, name) => {
    if (!Number.isInteger(Number(attempt)) || Number(attempt) < 1)
      throw new Error("missing run attempt");
    const directory = path.join(temporary, name);
    gh([
      "run",
      "download",
      String(id),
      "--repo",
      repo,
      "--pattern",
      `${artifact}-${attempt}`,
      "--pattern",
      `${artifact}-${attempt}-*`,
      "--dir",
      directory,
    ]);
    return readEvidence(directory);
  };
  try {
    let currentRun;
    try {
      currentRun = JSON.parse(gh(["api", `repos/${repo}/actions/runs/${runId}`]));
    } catch {
      evidence.unavailable.push("current run lookup unavailable");
    }
    try {
      const current = download(runId, runAttempt ?? currentRun?.run_attempt, "current");
      evidence.report = current.report;
      evidence.versions = current.versions;
      evidence.unavailable.push(
        ...(current.unavailable ?? []).map((reason) => `current run: ${reason}`),
      );
    } catch {
      evidence.unavailable.push("current run artifact missing or unreadable");
    }
    try {
      const runNumber = currentRun?.run_number;
      if (!Number.isInteger(runNumber)) throw new Error("missing current run number");
      let baseline;
      // Stop at the first page containing an earlier green run; gh projects only needed fields.
      for (let page = 1; !baseline; page++) {
        const runs = JSON.parse(
          gh([
            "api",
            `repos/${repo}/actions/workflows/${workflow}/runs?branch=main&event=push&status=success&per_page=100&page=${page}`,
            "--jq",
            ".workflow_runs | map({id, run_number, run_attempt, head_sha})",
          ]),
        );
        baseline = runs
          .filter((run) => run.run_number < runNumber)
          .sort((a, b) => b.run_number - a.run_number)[0];
        if (runs.length < 100) break;
      }
      if (baseline) {
        evidence.previousSha = baseline.head_sha;
        const prior = download(baseline.id, baseline.run_attempt, "previous");
        evidence.previous = prior.report;
        evidence.previousVersions = prior.versions;
        evidence.unavailable.push(
          ...(prior.unavailable ?? []).map((reason) => `last green run: ${reason}`),
        );
      } else evidence.unavailable.push(`no earlier successful ${workflow} main run`);
    } catch {
      evidence.unavailable.push("last green run artifact or lookup unavailable");
    }
    return evidence;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** Opens a P0 issue for a red tier, or comments on the open one; returns what it did. */
export function reportRedTier({ tier, repo, sha, url, evidence }) {
  const details = evidence ? `\n\n${formatEvidence({ tier, ...evidence })}` : "";
  const label = `tier${tier}-red`;
  const open = gh([
    ...["issue", "list", "--repo", repo, "--state", "open", "--label", label],
    ...["--json", "number", "--jq", ".[0].number // empty"],
  ]).trim();
  if (open) {
    const body = `Tier ${tier} failed again on ${sha}: ${url}${details}`;
    for (const part of publicationBodies(body))
      gh(["issue", "comment", open, "--repo", repo, "--body-file", "-"], part);
    return `commented on #${open}`;
  }
  gh(["label", "create", label, "--repo", repo, "--color", "B60205", "--force"]);
  const body = `Tier ${tier} (${COMMANDS[tier]}) failed on ${sha}: ${url}. Fix it before merging more work.${details}`;
  const [first, ...continuations] = publicationBodies(body);
  const issue = gh(
    [
      ...["issue", "create", "--repo", repo, "--label", label, "--label", "P0"],
      ...["--title", `Tier ${tier} tests failed on main`, "--body-file", "-"],
    ],
    first,
  ).trim();
  for (const part of continuations)
    gh(["issue", "comment", issue, "--repo", repo, "--body-file", "-"], part);
  return "opened a P0 issue";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const tier = args[0] === "--tier" && args.length === 2 ? args[1] : undefined;
  const fail = (message) => {
    console.error(message);
    process.exit(1);
  };
  if (!Object.hasOwn(COMMANDS, tier ?? ""))
    fail("usage: node scripts/ci/red-tier-report.mjs --tier <0|1|2>");
  const env = ["GITHUB_REPOSITORY", "GITHUB_SHA", "RUN_URL"];
  const missing = env.filter((name) => !process.env[name]);
  if (missing.length) fail(`missing environment variable(s): ${missing.join(", ")}`);
  const [repo, sha, url] = env.map((name) => process.env[name]);
  const evidence =
    EVIDENCE[tier] && process.env.GITHUB_RUN_ID
      ? loadRunEvidence(
          repo,
          process.env.GITHUB_RUN_ID,
          process.env.GITHUB_RUN_ATTEMPT,
          EVIDENCE[tier],
        )
      : undefined;
  console.log(reportRedTier({ tier, repo, sha, url, evidence }));
}
