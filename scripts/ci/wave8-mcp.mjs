import assert from "node:assert/strict";
import { governedLookup } from "./hosted-mcp.mjs";

export function servingEdge(output, resultArtifactId, query, hosted) {
  assert(output?.artifactId === resultArtifactId && typeof output.text === "string");
  const result = JSON.parse(output.text);
  assert(result.trust === "untrusted_evidence" && result.status === "ok");
  assert(Array.isArray(result.content) && result.content.length === 1);
  const [block] = result.content;
  assert(block.type === "text" && typeof block.text === "string");
  if (!hosted) {
    assert(block.text === "fixture");
    return null;
  }
  const colo = block.text.slice(-3);
  assert(/^[A-Z]{3}$/u.test(colo) && block.text === `${query}:${colo}`);
  return colo;
}

export async function wave8Mcp({ candidate, deploy }) {
  assert.match(candidate, /^[a-f0-9]{40}$/u);
  const hosted = process.env.CLOCKGROVE_CLOUD_ENVIRONMENT === "staging";
  if (hosted) {
    assert.equal(deploy.commit, candidate);
    assert.deepEqual(deploy, JSON.parse(process.env.CLOCKGROVE_STAGING_DEPLOY));
  } else assert.equal(deploy, null);

  const lookup = await governedLookup({
    edgeLookup: (output, id, query) => servingEdge(output, id, query, hosted),
  });
  return {
    name: "mcp",
    candidate,
    deploy,
    status: hosted ? "passed" : "hosted only",
    ...lookup,
  };
}
