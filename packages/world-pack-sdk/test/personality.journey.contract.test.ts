import { createHash } from "node:crypto";
import { createInitialComponentCatalog } from "@clockgrove/domain";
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
const authored = {
  traits: ["curious"],
  preferences: ["garden"],
  aversions: ["cellar"],
  communicationStyle: "warm",
};

async function source(state: unknown) {
  const archetype = encodeResource({
    id: "unit.resident",
    version: 1,
    traits: [],
    components: {
      "clockgrove.personality": { type: "clockgrove.personality", version: 1, state },
    },
  });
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
      id: "unit.personality",
      version: "1.0.0",
      engineCompatibility: ">=1.0.0 <2.0.0",
      dependencies: [],
      components: [{ type: "clockgrove.personality", version: 1 }],
      archetypes: [
        {
          id: "unit.resident",
          version: 1,
          path: "resident.json",
          sha256: await ports.sha256(archetype),
        },
      ],
      traits: [],
      actors: [],
      spaces: [],
      rules: [],
      capabilities: [],
      policies: [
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
    resources: { "resident.json": archetype, "clock.json": clock },
    dependencyArtifacts: [],
  };
}

it("builds authored Personality and refuses malformed values at their component paths", async () => {
  const valid = await source(authored);
  const validated = await validateWorldPack(valid, ports);
  expect(validated.ok).toBe(true);
  const built = await buildWorldPack(valid, ports);
  expect(built.ok).toBe(true);
  const personality = createInitialComponentCatalog()[11];
  expect(personality.privacyClass).toBe("public_scene");
  const value = personality.schema.parse(authored);
  const canonical =
    '{"type":"clockgrove.personality","version":1,"state":{"traits":["curious"],"preferences":["garden"],"aversions":["cellar"],"communicationStyle":"warm"}}';
  expect(personality.canonicalCodec.encode(value)).toBe(canonical);
  expect(personality.canonicalCodec.decode(canonical)).toEqual(authored);
  expect(
    personality.redact(value, {
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    }),
  ).toEqual(authored);
  expect(
    personality.redact(value, { privacyCeiling: { version: 1, allowedCategories: [] } }),
  ).toBeNull();
  for (const [state, field] of [
    [{ ...authored, communicationStyle: 7 }, "communicationStyle"],
    [{ ...authored, preferences: [""] }, "preferences.0"],
  ] as const) {
    expect(await validateWorldPack(await source(state), ports)).toEqual({
      ok: false,
      error: {
        code: "INVALID_STATE",
        path: `manifest.archetypes[0]#archetype.components["clockgrove.personality"].state.${field}`,
        message: expect.any(String),
      },
    });
  }
});
