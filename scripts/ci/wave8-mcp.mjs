import assert from "node:assert/strict";
import { governedLookup } from "./hosted-mcp.mjs";

export async function wave8Mcp({ candidate, deploy }) {
  assert.match(candidate, /^[a-f0-9]{40}$/u);
  const hosted = process.env.CLOCKGROVE_CLOUD_ENVIRONMENT === "staging";
  if (hosted) {
    assert.equal(deploy.commit, candidate);
    assert.deepEqual(deploy, JSON.parse(process.env.CLOCKGROVE_STAGING_DEPLOY));
  } else assert.equal(deploy, null);

  const lookup = await governedLookup({ sampleClock: true });
  return {
    name: "mcp",
    candidate,
    deploy,
    status: hosted ? "passed" : "hosted only",
    ...lookup,
  };
}
