import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  buildWorldPack,
  encodeResource,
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
async function source(value: unknown) {
  const clock = encodeResource({
    type: "clockgrove.clock-policy",
    epoch: 0n,
    wallEpoch: "2026-01-01T00:00:00.000Z",
    simulationMillisecondsPerWallMillisecond: 1,
    decisionIntervalMs: 60000n,
  });
  const policy = encodeResource(value);
  return {
    manifest: {
      schemaVersion: 2,
      id: "unit.death",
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
        { id: "unit.death", version: 1, path: "death.json", sha256: await ports.sha256(policy) },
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
    resources: { "death.json": policy, "clock.json": clock },
    dependencyArtifacts: [],
  };
}

it("builds declared death policies and rejects malformed fields and duplicates at their paths", async () => {
  const policy = { type: "clockgrove.death-policy", schemaVersion: 1, privateMemories: "retain" };
  for (const privateMemories of ["retain", "inaccessible"]) {
    expect((await buildWorldPack(await source({ ...policy, privateMemories }), ports)).ok).toBe(
      true,
    );
  }
  for (const [value, code, path] of [
    [{ ...policy, schemaVersion: 2 }, "INVALID_POLICY", ".schemaVersion"],
    [{ ...policy, privateMemories: "public" }, "INVALID_POLICY", ".privateMemories"],
    [{ type: policy.type, schemaVersion: 1 }, "MISSING_FIELD", ".privateMemories"],
    [{ ...policy, sessions: "active" }, "UNKNOWN_FIELD", ".sessions"],
  ] as const) {
    expect(await validateWorldPack(await source(value), ports)).toEqual({
      ok: false,
      error: { code, path: `manifest.policies[0]${path}`, message: expect.any(String) },
    });
  }
  const duplicate = await source(policy);
  duplicate.manifest.policies.push({
    ...duplicate.manifest.policies[0]!,
    id: "unit.death-again",
    path: "death-again.json",
  });
  Object.assign(duplicate.resources, { "death-again.json": duplicate.resources["death.json"] });
  expect(await buildWorldPack(duplicate, ports)).toEqual({
    ok: false,
    error: { code: "DUPLICATE_POLICY", path: "manifest.policies[2]", message: expect.any(String) },
  });
});
