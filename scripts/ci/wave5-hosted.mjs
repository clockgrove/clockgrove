import assert from "node:assert/strict";
import { readHostedEvidence } from "./hosted-qualification.mjs";

const command = "qualify:wave5:staging";

// The finish command checks the pre-redeploy checkpoint as well as the Wave 5 journey.
// A start receipt alone proves neither row.
export async function wave5HostedRows(directory, candidate) {
  let evidence = null;
  if (directory !== undefined) {
    assert(candidate.clean, "hosted evidence needs a clean candidate");
    const { record, digest } = await readHostedEvidence(directory, {
      command,
      candidate: candidate.commit,
    });
    assert.equal(record.environment, "staging");
    assert.equal(record.world, "worlds/fixture");
    assert(
      record.deploy.runId && record.deploy.completedAt && record.qualification?.runId,
      "missing staging deploy or qualification run",
    );
    assert.equal(record.outcome, "passed", "hosted Wave 5 qualification did not pass");
    evidence = {
      command,
      run: record.qualification.runId,
      digest,
      candidate: record.candidate,
      deploy: record.deploy,
    };
  }
  const hosted = { status: evidence ? "passed" : "pending", ownerIssue: 1344, evidence };
  return [
    { item: command, note: "the hosted Wave 5 fixture conversation", ...hosted },
    {
      item: "scene-socket hibernation",
      note: "attachment recovery and PostgreSQL resume across a staging redeploy",
      ...hosted,
    },
    {
      status: "pending",
      evidence: null,
      item: "real-provider staging tests",
      ownerIssue: 3,
      blockedOn: [1, 2],
      note: "manual only, with a repository secret, never in CI by default (owner decision, issue 19): CLOCKGROVE_MODEL_LIVE=1 pnpm --filter @clockgrove/model-gateway test:live, and the evals with --live",
    },
    {
      status: "pending",
      evidence: null,
      item: "hosted MCP egress",
      ownerIssue: 731,
      note: "the deterministic fixture MCP servers deployed as their own staging Worker on a separate host (owner decision 3a, issue 169)",
    },
  ];
}
