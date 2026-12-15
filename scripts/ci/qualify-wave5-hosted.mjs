import assert from "node:assert/strict";
import { readHostedEvidence } from "./hosted-qualification.mjs";

/** Hosted qualification of Waves 2-5 (owner decision 2a, issue 169), blocked on staging and deploy. */
export const HOSTED = { ownerIssue: 3, blockedOn: [1, 2] };

const command = "qualify:wave5:mcp:staging";

export async function wave5HostedQualification(candidate, directory) {
  const hostedQualification = [
    {
      item: "qualify:wave5:staging",
      note: "the hosted Wave 5 qualification; the command does not exist yet",
    },
    {
      item: "real-provider staging tests",
      note: "manual only, with a repository secret, never in CI by default (owner decision, issue 19): CLOCKGROVE_MODEL_LIVE=1 pnpm --filter @clockgrove/model-gateway test:live, and the evals with --live",
    },
  ].map((entry) => ({ ...entry, status: "pending", ...HOSTED, evidence: null }));
  const mcp = {
    item: "hosted MCP egress",
    note: "the deterministic fixture MCP servers deployed as their own staging Worker on a separate host (owner decision 3a, issue 169)",
  };
  if (directory === undefined) {
    return [...hostedQualification, { ...mcp, status: "pending", ...HOSTED, evidence: null }];
  }
  const { record, digest } = await readHostedEvidence(directory, { command, candidate });
  assert.equal(record.environment, "staging", "expected staging evidence");
  assert.equal(record.world, "worlds/fixture", "expected fixture world evidence");
  assert.equal(record.outcome, "passed", "hosted MCP qualification did not pass");
  const run = record.qualification?.runId;
  assert(typeof run === "string" && run.trim(), "missing hosted qualification run");
  return [...hostedQualification, { ...mcp, status: "passed", evidence: { command, run, digest } }];
}
