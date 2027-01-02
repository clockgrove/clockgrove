// The world release guard: a deploy releases only a qualified candidate, and its evidence record
// names the world, its pack version and the Clockgrove commit it was qualified at.
import assert from "node:assert/strict";

// The engine and its qualification evidence come from Clockgrove itself: admission and the reusable
// deploy (.github/workflows/deploy.yml) read this repository, never one a caller names.
export const CLOCKGROVE_REPOSITORY = "clockgrove/clockgrove";

export function assertQualifiedCandidate(manifest, { candidate, tree, runId }) {
  assert.equal(manifest.candidate.commit, candidate, "qualified artifact candidate mismatch");
  assert.equal(manifest.candidate.tree, tree, "qualified artifact tree mismatch");
  assert.equal(manifest.execution.runId, runId, "qualified CI run mismatch");
  // test:runtime runs only in Qualification (quality.yml's cut-candidate gate allows the same).
  const missing = manifest.extensions.missingCommands.filter((name) => name !== "test:runtime");
  assert(
    manifest.commands.length > 0 &&
      manifest.commands.every((command) => command.status === "passed") &&
      missing.length === 0,
    `required actual CI outcomes missing or failed${missing.length ? `: ${missing.join(", ")} missing` : ""}`,
  );
  assert.equal(
    manifest.execution.provider,
    "github-actions",
    "qualified candidate requires authenticated CI evidence",
  );
  assert(
    manifest.candidate.clean && manifest.candidate.buildDigest,
    "qualified build evidence absent",
  );
}

export const deploymentRecord = (world, environment, manifest) => ({
  environment,
  world: { id: world.id, packVersion: world.packVersion },
  clockgroveCommit: world.clockgroveCommit,
  commit: manifest.candidate.commit,
  buildDigest: manifest.candidate.buildDigest,
  status: "held",
  phases: [],
});
