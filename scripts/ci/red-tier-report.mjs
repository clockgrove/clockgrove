#!/usr/bin/env node
// The Quality hand-over's tier1-report job calls this on a red tier 1 run (docs/runbooks/testing.md,
// "Test tiers", issue 726): it opens one P0 issue per red tier, or comments on the open one.
// Usage: node scripts/ci/red-tier-report.mjs --tier <1|2>; reads GITHUB_REPOSITORY, GITHUB_SHA, RUN_URL.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const COMMANDS = { 1: "pnpm run test:tier1", 2: "the nightly Qualification run" };

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

/** Opens a P0 issue for a red tier, or comments on the open one; returns what it did. */
export function reportRedTier({ tier, repo, sha, url }) {
  const label = `tier${tier}-red`;
  const open = gh([
    ...["issue", "list", "--repo", repo, "--state", "open", "--label", label],
    ...["--json", "number", "--jq", ".[0].number // empty"],
  ]).trim();
  if (open) {
    const body = `Tier ${tier} failed again on ${sha}: ${url}`;
    gh(["issue", "comment", open, "--repo", repo, "--body", body]);
    return `commented on #${open}`;
  }
  gh(["label", "create", label, "--repo", repo, "--color", "B60205", "--force"]);
  const body = `Tier ${tier} (${COMMANDS[tier]}) failed on ${sha}: ${url}. Fix it before merging more work.`;
  gh([
    ...["issue", "create", "--repo", repo, "--label", label, "--label", "P0"],
    ...["--title", `Tier ${tier} tests failed on main`, "--body", body],
  ]);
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
    fail("usage: node scripts/ci/red-tier-report.mjs --tier <1|2>");
  const env = ["GITHUB_REPOSITORY", "GITHUB_SHA", "RUN_URL"];
  const missing = env.filter((name) => !process.env[name]);
  if (missing.length) fail(`missing environment variable(s): ${missing.join(", ")}`);
  const [repo, sha, url] = env.map((name) => process.env[name]);
  console.log(reportRedTier({ tier, repo, sha, url }));
}
