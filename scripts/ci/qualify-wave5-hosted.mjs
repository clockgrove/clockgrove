import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { RECORD, readHostedEvidence } from "./hosted-qualification.mjs";

const STAGING = "qualify:wave5:staging";
const MCP = "qualify:wave5:mcp:staging";
/** The real-provider runs stay manual (issue 3), blocked on staging and deploy. */
export const REAL_PROVIDER = { ownerIssue: 3, blockedOn: [1, 2] };

function validRunId(value) {
  return typeof value === "string" && /^[1-9]\d*$/u.test(value);
}

// GitHub supplies UTC job timestamps. Round-trip to reject dates Date.parse normalizes.
function validCompletion(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value))
    return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

/** A downloaded artifact of `command` on `commit`, checked: { command, run, digest, candidate, deploy }. */
async function checkedEvidence(directory, command, commit) {
  const { record, digest } = await readHostedEvidence(directory, { command, candidate: commit });
  assert.equal(record.environment, "staging", "expected staging evidence");
  assert.equal(record.world, "worlds/fixture", "expected fixture world evidence");
  assert(
    validRunId(record.deploy.runId) &&
      validRunId(record.qualification?.runId) &&
      validCompletion(record.deploy.completedAt),
    "invalid staging deploy or qualification run",
  );
  assert.equal(record.outcome, "passed", `hosted ${command} did not pass`);
  return {
    command,
    run: record.qualification.runId,
    digest,
    candidate: record.candidate,
    deploy: record.deploy,
  };
}

/**
 * The Wave 5 hosted rows. Each directory is one downloaded hosted-evidence artifact of
 * qualify:wave5:staging or qualify:wave5:mcp:staging; a row is credited only by its command's.
 * The staging finish checks the pre-redeploy checkpoint as well as the Wave 5 journey, so a start
 * receipt alone proves neither of its rows.
 */
export async function wave5HostedQualification(candidate, directories = []) {
  assert(directories.length === 0 || candidate.clean, "hosted evidence needs a clean candidate");
  const evidence = {};
  for (const directory of directories) {
    const { command } = JSON.parse(await readFile(path.join(directory, RECORD), "utf8"));
    assert([STAGING, MCP].includes(command), `${command} is not Wave 5 hosted evidence`);
    assert(!evidence[command], `two hosted evidence directories for ${command}`);
    evidence[command] = await checkedEvidence(directory, command, candidate.commit);
  }
  const row = (command, ownerIssue, item, note) => ({
    item,
    note,
    status: evidence[command] ? "passed" : "pending",
    ownerIssue,
    evidence: evidence[command] ?? null,
  });
  return [
    row(STAGING, 1344, STAGING, "the hosted Wave 5 fixture conversation"),
    row(
      STAGING,
      1344,
      "scene-socket hibernation",
      "attachment recovery and PostgreSQL resume across a staging redeploy",
    ),
    {
      item: "real-provider staging tests",
      note: "manual only, with a repository secret, never in CI by default (owner decision, issue 19): CLOCKGROVE_MODEL_LIVE=1 pnpm --filter @clockgrove/model-gateway test:live, and the evals with --live",
      status: "pending",
      ...REAL_PROVIDER,
      evidence: null,
    },
    row(
      MCP,
      731,
      "hosted MCP egress",
      "the deterministic fixture MCP servers deployed as their own staging Worker on a separate host (owner decision 3a, issue 169)",
    ),
  ];
}
