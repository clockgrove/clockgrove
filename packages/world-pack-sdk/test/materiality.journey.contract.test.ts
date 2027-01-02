import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  buildWorldPack,
  encodeResource,
  MATERIALITY_POLICY_TYPE,
  NAMED_RANDOM_ALGORITHM,
  validateWorldPack,
  type WorldPackPorts,
} from "../src/index.js";

const ports: WorldPackPorts = {
  canonicalBytes: encodeResource,
  commandCatalog: [],
  async sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
  },
};
async function source(policy: unknown) {
  const materiality = encodeResource(policy);
  const clock = encodeResource({
    type: "clockgrove.clock-policy",
    epoch: 0n,
    wallEpoch: "2026-01-01T00:00:00.000Z",
    simulationMillisecondsPerWallMillisecond: 1,
    decisionIntervalMs: 60000n,
  });
  return {
    manifest: {
      schemaVersion: 2,
      id: "unit.materiality-pack",
      version: "1.0.0",
      engineCompatibility: ">=1.0.0 <2.0.0",
      dependencies: [],
      components: [],
      archetypes: [],
      traits: [],
      actors: [],
      spaces: [],
      rules: [],
      capabilities: [],
      policies: [
        {
          id: "unit.materiality",
          version: 1,
          path: "materiality.json",
          sha256: await ports.sha256(materiality),
        },
        { id: "unit.clock", version: 1, path: "clock.json", sha256: await ports.sha256(clock) },
      ],
      cognitiveSeeds: [],
      randomStreams: [
        {
          name: "weather",
          algorithm: NAMED_RANDOM_ALGORITHM,
          algorithmVersion: 1,
          seed: "unit",
          state: [-1, 5, -6, 0],
          draws: 0,
        },
      ],
      assets: [],
      seedCommands: [],
      migrations: [],
      expectedSeedProjectionHash: "0".repeat(64),
    },
    resources: { "materiality.json": materiality, "clock.json": clock },
    dependencyArtifacts: [],
  };
}

const weights = {
  semanticImportance: 9,
  relationshipRelevance: 8,
  memberRelevance: 7,
  novelty: 6,
  consequence: 5,
  unresolvedPromises: 4,
  lifecycle: 3,
  safety: 2,
  currentInterest: 0,
};
it("builds materiality policies and refuses malformed weights at exact paths", async () => {
  const valid = { type: MATERIALITY_POLICY_TYPE, weights };
  expect((await buildWorldPack(await source(valid), ports)).ok).toBe(true);
  for (const field of Object.keys(weights)) {
    const missing: Record<string, number> = { ...weights };
    delete missing[field];
    expect(await validateWorldPack(await source({ ...valid, weights: missing }), ports)).toEqual({
      ok: false,
      error: {
        code: "MISSING_FIELD",
        path: `manifest.policies[0].weights.${field}`,
        message: "missing field",
      },
    });
    const malformed = { ...valid, weights: { ...weights, [field]: -1 } };
    expect(await validateWorldPack(await source(malformed), ports)).toEqual({
      ok: false,
      error: {
        code: "INVALID_POLICY",
        path: `manifest.policies[0].weights.${field}`,
        message: "expected a nonnegative safe integer",
      },
    });
  }
});
